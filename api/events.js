// Swipe/save event intake for Moetiv's shared database (Neon Postgres).
//
// The Moetiv app is account-free: everything a shopper does lives on
// their device (localStorage is the source of truth). This endpoint is
// the app's fire-and-forget outbox — the client batches swipe/save
// events and POSTs them here so Moetiv can see REAL demand per car
// (right swipes + saves are the demand signal). The client never blocks
// on this endpoint and never reads its own events back; if the endpoint
// is missing (the Muse preview has no /api routes) the client treats
// it as a silent no-op. See ~/workspace/motiv-outreach/neon-events-contract.md
// for the client contract.
//
// POST /api/events
//   Body (JSON):
//     {
//       "deviceId": "…",                 // required — the app's on-device id
//       "events": [                      // required — 1..100 per batch
//         {
//           "type": "swipe_right" | "swipe_left" | "save" | "unsave",
//           "carId": "SALCL2FX6TH373627",   // required — VIN (or listing id)
//           "car": {                        // optional snapshot, all fields optional
//             "year": 2026, "make": "Land Rover", "model": "Discovery Sport",
//             "price": 48480, "dealer": "Land Rover Willow Grove"
//           },
//           "ts": "2026-12-02T16:50:00.000Z"  // required — client timestamp
//         }                                   // (ISO string or epoch ms)
//       ],
//       "dryRun": false   // true => validate + return the SQL, store nothing
//     }
//
// GET /api/events?counts=1
//   Admin read-back of per-car aggregates (saves / right / left swipes),
//   straight from swipe_events. Exists ONLY when EVENTS_ADMIN_KEY is set
//   in the environment AND the request carries it in the x-admin-key
//   header; every other GET is a plain 404 so the route does not
//   advertise itself. Numbers are real table counts — never estimates.
//
// Responses:
//   200 { ok: true, stored: <events written> }
//   200 { ok: true, dryRun: true, statements: [{ text, params }] }
//   200 { ok: true, counts: [{ carId, year, make, model, dealerName, saves, swipeRight, swipeLeft }] }
//   400 { ok: false, error: "…" }   — malformed payload, plain reason
//   404 { ok: false, error: "Not found" }   — counts without the admin key
//   503 { ok: false, error: "Database is not configured yet (DATABASE_URL missing)" }
//
// Storage: Neon Postgres via process.env.DATABASE_URL (never committed,
// never sent to the browser, never logged). The schema self-creates on
// first use (CREATE TABLE IF NOT EXISTS) — nobody runs SQL by hand:
//   app_users(device_id, first_seen, last_seen)
//   swipe_events(id, device_id, car_id, event_type, client_ts, received_at)
//   cars(car_id, year, make, model, price, dealer_name, last_seen)
//     — upserted from event payloads so counts stay interpretable after
//       the deck changes (a car can leave the deck; its row stays).
//   dealer_replies(id, dealer_email, car_id, device_id, subject, body,
//     received_at) — landing table only; nothing writes it yet. It is
//     where dealer replies will land when the reply inbox is built.
//
// Driver: @neondatabase/serverless (Neon's fetch-based driver, made for
// serverless functions), required LAZILY — only on the code path that
// actually connects — so validation and dry runs work with no install.
//
// CLI dry run (no network, no database):
//   node api/events.js --dry-run
//   Validates a set of sample payloads (good batch, bad event type,
//   oversized batch, missing deviceId) and prints the SQL each accepted
//   payload WOULD run.
'use strict';

const EVENT_TYPES = ['swipe_right', 'swipe_left', 'save', 'unsave'];
const MAX_BATCH = 100;
const MAX_DEVICE_ID = 128;
const MAX_CAR_ID = 64;
const MAX_CAR_TEXT = 120;

// ---------------------------------------------------------------------
// Schema. Fixed DDL, run once per cold start before the first write.
// ---------------------------------------------------------------------
const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS app_users (
     device_id  text PRIMARY KEY,
     first_seen timestamptz NOT NULL DEFAULT now(),
     last_seen  timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS swipe_events (
     id          bigserial PRIMARY KEY,
     device_id   text NOT NULL,
     car_id      text NOT NULL,
     event_type  text NOT NULL,
     client_ts   timestamptz,
     received_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS swipe_events_car_idx ON swipe_events (car_id)`,
  `CREATE INDEX IF NOT EXISTS swipe_events_device_idx ON swipe_events (device_id)`,
  `CREATE TABLE IF NOT EXISTS cars (
     car_id      text PRIMARY KEY,
     year        int,
     make        text,
     model       text,
     price       int,
     dealer_name text,
     last_seen   timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS dealer_replies (
     id           bigserial PRIMARY KEY,
     dealer_email text,
     car_id       text,
     device_id    text,
     subject      text,
     body         text,
     received_at  timestamptz NOT NULL DEFAULT now()
   )`,
];

// ---------------------------------------------------------------------
// Validation + normalization. Strict on purpose: this table is the
// demand record, and garbage in would poison every count read back.
// Returns { ok: true, deviceId, events } or { ok: false, error }.
// ---------------------------------------------------------------------
function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.slice(0, max);
}

function cleanInt(v, min, max) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const i = Math.trunc(n);
  if (i < min || i > max) return null;
  return i;
}

function cleanTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function validateBatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Body must be a JSON object with deviceId and events' };
  }
  const deviceId = cleanText(body.deviceId, MAX_DEVICE_ID);
  if (!deviceId) {
    return { ok: false, error: 'Missing required field: deviceId (non-empty string)' };
  }
  if (!Array.isArray(body.events) || body.events.length === 0) {
    return { ok: false, error: 'Missing required field: events (non-empty array)' };
  }
  if (body.events.length > MAX_BATCH) {
    return { ok: false, error: 'Batch too large: ' + body.events.length + ' events (max ' + MAX_BATCH + ')' };
  }
  const events = [];
  for (let i = 0; i < body.events.length; i++) {
    const ev = body.events[i];
    const at = 'events[' + i + ']';
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      return { ok: false, error: at + ' must be an object' };
    }
    if (EVENT_TYPES.indexOf(ev.type) === -1) {
      return { ok: false, error: at + '.type must be one of: ' + EVENT_TYPES.join(', ') };
    }
    const carId = cleanText(ev.carId, MAX_CAR_ID);
    if (!carId) {
      return { ok: false, error: at + '.carId is required (non-empty string)' };
    }
    const ts = cleanTs(ev.ts);
    if (!ts) {
      return { ok: false, error: at + '.ts is required (ISO timestamp or epoch ms)' };
    }
    // Optional car snapshot — every field optional, wrong types dropped
    // to null rather than failing the whole event.
    let car = null;
    if (ev.car && typeof ev.car === 'object' && !Array.isArray(ev.car)) {
      const rawDealer = ev.car.dealer;
      const dealerName = (rawDealer && typeof rawDealer === 'object')
        ? cleanText(rawDealer.name, MAX_CAR_TEXT)
        : cleanText(rawDealer, MAX_CAR_TEXT);
      car = {
        year: cleanInt(ev.car.year, 1900, 2100),
        make: cleanText(ev.car.make, MAX_CAR_TEXT),
        model: cleanText(ev.car.model, MAX_CAR_TEXT),
        price: cleanInt(ev.car.price, 0, 100000000),
        dealerName: dealerName,
      };
    }
    events.push({ type: ev.type, carId: carId, ts: ts, car: car });
  }
  return { ok: true, deviceId: deviceId, events: events };
}

// ---------------------------------------------------------------------
// Statement building. One list of { text, params } per batch — the SAME
// list is printed by dry runs and executed live, so what a dry run shows
// is exactly what would hit the database.
// ---------------------------------------------------------------------
function buildStatements(deviceId, events) {
  const stmts = SCHEMA_STATEMENTS.map(function (text) { return { text: text, params: [] }; });
  stmts.push({
    text: `INSERT INTO app_users (device_id, first_seen, last_seen)
           VALUES ($1, now(), now())
           ON CONFLICT (device_id) DO UPDATE SET last_seen = now()`,
    params: [deviceId],
  });
  for (const ev of events) {
    const c = ev.car || {};
    stmts.push({
      text: `INSERT INTO cars (car_id, year, make, model, price, dealer_name, last_seen)
             VALUES ($1, $2, $3, $4, $5, $6, now())
             ON CONFLICT (car_id) DO UPDATE SET
               year        = COALESCE(EXCLUDED.year, cars.year),
               make        = COALESCE(EXCLUDED.make, cars.make),
               model       = COALESCE(EXCLUDED.model, cars.model),
               price       = COALESCE(EXCLUDED.price, cars.price),
               dealer_name = COALESCE(EXCLUDED.dealer_name, cars.dealer_name),
               last_seen   = now()`,
      params: [ev.carId, c.year || null, c.make || null, c.model || null, c.price || null, c.dealerName || null],
    });
    stmts.push({
      text: `INSERT INTO swipe_events (device_id, car_id, event_type, client_ts)
             VALUES ($1, $2, $3, $4)`,
      params: [deviceId, ev.carId, ev.type, ev.ts],
    });
  }
  return stmts;
}

const COUNTS_SQL = `SELECT e.car_id AS car_id,
       c.year AS year, c.make AS make, c.model AS model, c.dealer_name AS dealer_name,
       COUNT(*) FILTER (WHERE e.event_type = 'save')        AS saves,
       COUNT(*) FILTER (WHERE e.event_type = 'swipe_right') AS swipe_right,
       COUNT(*) FILTER (WHERE e.event_type = 'swipe_left')  AS swipe_left
     FROM swipe_events e
     LEFT JOIN cars c ON c.car_id = e.car_id
     GROUP BY e.car_id, c.year, c.make, c.model, c.dealer_name
     ORDER BY saves DESC, swipe_right DESC, e.car_id ASC`;

// ---------------------------------------------------------------------
// Database access. Lazy driver load + one-time schema init per cold
// start. Only ever called when DATABASE_URL is set.
// ---------------------------------------------------------------------
let schemaReady = null;

async function getSql() {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  // Lazy: validation, dry runs, and the unconfigured path never load it.
  const { neon } = require('@neondatabase/serverless');
  const sql = neon(url);
  if (typeof sql.query !== 'function') {
    throw new Error('@neondatabase/serverless: sql.query unavailable (driver too old)');
  }
  if (!schemaReady) {
    schemaReady = (async function () {
      for (const text of SCHEMA_STATEMENTS) {
        await sql.query(text, []);
      }
    })();
    // A failed init must not poison the cold start forever.
    schemaReady.catch(function () { schemaReady = null; });
  }
  await schemaReady;
  return sql;
}

async function runStatements(stmts) {
  const sql = await getSql();
  // Schema statements lead the list; getSql already ran them, so skip
  // re-running the DDL here and execute from the first data statement.
  for (let i = SCHEMA_STATEMENTS.length; i < stmts.length; i++) {
    await sql.query(stmts[i].text, stmts[i].params);
  }
}

// ---------------------------------------------------------------------
// Handler.
// ---------------------------------------------------------------------
module.exports = async function (req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // --- Admin counts read-back. 404 unless the key exists AND matches,
  // so the route does not advertise itself. ---
  if (req.method === 'GET') {
    const adminKey = process.env.EVENTS_ADMIN_KEY;
    const given = req.headers && req.headers['x-admin-key'];
    let wantsCounts = false;
    try {
      const q = req.query || {};
      if (q.counts === '1' || q.counts === 'true') wantsCounts = true;
      if (!wantsCounts && req.url) {
        wantsCounts = new URL(req.url, 'http://localhost').searchParams.get('counts') === '1';
      }
    } catch (e) { wantsCounts = false; }
    if (!wantsCounts || !adminKey || given !== adminKey) {
      return res.status(404).json({ ok: false, error: 'Not found' });
    }
    if (!process.env.DATABASE_URL) {
      return res.status(503).json({ ok: false, error: 'Database is not configured yet (DATABASE_URL missing)' });
    }
    try {
      const sql = await getSql();
      const rows = await sql.query(COUNTS_SQL, []);
      const counts = rows.map(function (r) {
        return {
          carId: r.car_id,
          year: r.year, make: r.make, model: r.model, dealerName: r.dealer_name,
          saves: Number(r.saves), swipeRight: Number(r.swipe_right), swipeLeft: Number(r.swipe_left),
        };
      });
      return res.status(200).json({ ok: true, counts: counts });
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'Database read failed' });
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Use POST with an event batch (see api/events.js header)' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) {
      return res.status(400).json({ ok: false, error: 'Body must be valid JSON' });
    }
  }
  body = body || {};

  const v = validateBatch(body);
  if (!v.ok) {
    return res.status(400).json({ ok: false, error: v.error });
  }

  const stmts = buildStatements(v.deviceId, v.events);

  // --- Dry run: validate + show the SQL, store nothing (the repo's
  // dryRun convention — see api/deal-outreach.js). Works with or without
  // a database configured; never connects. ---
  if (body.dryRun === true) {
    return res.status(200).json({ ok: true, dryRun: true, statements: stmts });
  }

  // --- Fail soft when the database is not configured: plain 503, no
  // crash, no pretended success. The client treats this as a no-op. ---
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ ok: false, error: 'Database is not configured yet (DATABASE_URL missing)' });
  }

  try {
    await runStatements(stmts);
    return res.status(200).json({ ok: true, stored: v.events.length });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Database write failed' });
  }
};

// ---------------------------------------------------------------------
// CLI dry run: node api/events.js --dry-run
// Validates sample payloads and prints the SQL the accepted ones WOULD
// run. No network, no database, no driver load.
// ---------------------------------------------------------------------
if (require.main === module) {
  if (process.argv.indexOf('--dry-run') === -1) {
    console.log('Usage: node api/events.js --dry-run');
    console.log('  Validates sample event payloads and prints the SQL they would run.');
    console.log('  (The endpoint itself is the module export — deploy it as a Vercel function.)');
    process.exit(0);
  }

  const nowIso = new Date().toISOString();
  const goodEvent = {
    type: 'save',
    carId: 'SALCL2FX6TH373627',
    car: { year: 2026, make: 'Land Rover', model: 'Discovery Sport', price: 48480, dealer: 'Land Rover Willow Grove' },
    ts: nowIso,
  };
  const samples = [
    {
      name: 'good batch (save + swipe_right + swipe_left)',
      expect: 'accept',
      body: {
        deviceId: 'device-dry-run-0001',
        events: [
          goodEvent,
          { type: 'swipe_right', carId: '1HGBH41JXMN109186', ts: nowIso },
          { type: 'swipe_left', carId: '3HDSA2H57TM702818', car: { year: 2026, make: 'Acura', model: 'ADX' }, ts: Date.now() },
        ],
      },
    },
    {
      name: 'bad event type',
      expect: 'reject',
      body: { deviceId: 'device-dry-run-0001', events: [{ type: 'double_tap', carId: 'SALCL2FX6TH373627', ts: nowIso }] },
    },
    {
      name: 'oversized batch (101 events)',
      expect: 'reject',
      body: {
        deviceId: 'device-dry-run-0001',
        events: Array.from({ length: MAX_BATCH + 1 }, function () {
          return { type: 'swipe_left', carId: 'SALCL2FX6TH373627', ts: nowIso };
        }),
      },
    },
    {
      name: 'missing deviceId',
      expect: 'reject',
      body: { events: [goodEvent] },
    },
  ];

  let failures = 0;
  for (const s of samples) {
    console.log('--- ' + s.name + ' (expect: ' + s.expect + ')');
    const v = validateBatch(s.body);
    if (!v.ok) {
      console.log('REJECTED: ' + v.error);
      if (s.expect !== 'reject') failures++;
      continue;
    }
    console.log('ACCEPTED: ' + v.events.length + ' event(s) for device ' + v.deviceId);
    if (s.expect !== 'accept') { failures++; continue; }
    const stmts = buildStatements(v.deviceId, v.events);
    for (const st of stmts) {
      console.log('SQL> ' + st.text.replace(/\s+/g, ' ').trim());
      if (st.params.length) console.log('     params: ' + JSON.stringify(st.params));
    }
  }
  console.log('---');
  console.log(failures === 0 ? 'Dry run OK: all sample outcomes as expected.' : 'Dry run FAILED: ' + failures + ' unexpected outcome(s).');
  process.exit(failures === 0 ? 0 : 1);
}
