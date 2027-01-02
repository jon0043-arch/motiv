// Deal outreach for Motiv's AI agent (v1, email-first).
//
// The app collects the buyer's background (name, email, target car, lease/
// finance targets, trade-in incl. amount owed + photos) and, only with the
// buyer's explicit consent, POSTs the packet here. This serverless function
// emails the dealer on the buyer's behalf via the Resend HTTPS API — the
// same pattern proven in Helios. The Resend key lives in
// process.env.RESEND_API_KEY and is never committed, never sent to the
// browser, and never logged.
//
// POST /api/deal-outreach
//   Body (JSON):
//     {
//       "buyer":   { "name": "…", "email": "…", "phone": "…" },   // name + email required
//       "car":     { "year": 2025, "make": "…", "model": "…", "trim": "…",
//                    "price": 52345, "mileage": 12345, "vin": "…",
//                    "url": "https://www.cargurus.com/Cars/listing/…",
//                    "dealer": { "name": "…", "city": "…", "phone": "…" } },
//       "deal":    { "type": "lease" | "finance", "monthlyTarget": 650,
//                    "down": 2000, "termMonths": 36, "maxOtd": 55000 },
//       "tradeIn": { "hasTrade": true, "year": 2019, "make": "…", "model": "…",
//                    "vin": "…", "mileage": 61234, "owed": 9800,
//                    "condition": "…", "photos": [{ "name": "exterior.jpg",
//                    "dataUrl": "data:image/jpeg;base64,…" }] },
//       "notes": "…",
//       "dealerEmail": "sales@dealer.example",   // required — never guessed server-side
//       "consent": true,                          // required — buyer authorised outreach
//       "dryRun": false                           // true => compose + return, do not send
//     }
//
// CRM lead path (ADF/XML): when the dealer's CRM intake address is known
// (api/crm-directory.js — verified addresses only, never guessed), the
// lead goes into their CRM as a proper ADF/XML internet lead instead of
// a plain email. The ADF is composed by api/adf-lead.js and sent as an
// application/xml attachment (the ADF 1.0 spec's multipart transfer
// method) with a short human-readable body; trade-in photos ride along
// as attachments for the appraiser. Reply-To is still the buyer, the
// buyer is still CC'd, and the consent gate still applies. The response
// reports channel: "crm" (with crmEmail and the composed adf in dryRun)
// or channel: "email" for the plain path. Follow-ups always use the
// plain path — a follow-up is not a new lead, and re-sending ADF would
// duplicate it. When no CRM address is on file, the flow is exactly the
// plain email it has always been — never fail, never guess an address.
//
// Responses:
//   200 { ok: true, sent: true, channel: "email"|"crm", messageId, dealerEmail, sentAt }
//   200 { ok: true, dryRun: true, channel: "email"|"crm", email: { to, from, replyTo, subject, text } }
//       (crm dryRun also returns crmEmail and adf: the composed ADF/XML lead)
//   400 { ok: false, error: "Missing required field(s): …" }
//   422 { ok: false, error: "no_dealer_email", dealerPhone, callScript }
//         — no email address AND no CRM intake address is known for this
//         dealer; do NOT guess one. The app shows the dealer phone +
//         call script instead.
//   503 { ok: false, error: "Deal outreach is not configured yet (RESEND_API_KEY missing)" }
//
// Rules baked in: no invented trade-in value (only user-entered numbers are
// stated; any estimate is labelled as an estimate), no firm offer, no claim
// a deal is closed — the email asks the dealer for their best price, a
// trade-in appraisal, and availability, and asks them to reply to the buyer.
// Trade-in photos are attached as files, capped at 10 photos / 10 MB total.
//
// CRM lead path: api/adf-lead.js composes the ADF/XML lead,
// api/crm-directory.js holds the verified CRM intake addresses.
const { buildAdfLead } = require('./adf-lead');
const { findCrmAddress } = require('./crm-directory');

// A real first AND last name (Jon, Dec 2, 2026: "I want the people
// to put their real name in"). Dealers only work leads with a real
// name on them, so the server enforces the same rule the app's
// deal flow does — the client is never trusted on this. Structural
// sanity only: two or more parts, each at least two letters
// (hyphens and apostrophes inside a part are fine). This is a form
// requirement, not identity verification, and nothing claims the
// name is verified.
function validRealName(s) {
  const v = String(s || '').trim().replace(/\s+/g, ' ');
  if (!v) return false;
  const parts = v.split(' ');
  if (parts.length < 2) return false;
  return parts.every((p) => p.length >= 2
    && /^[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’-][A-Za-zÀ-ÖØ-öø-ÿ]+)*$/.test(p));
}

module.exports = async function(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Use POST with a deal packet (see api/deal-outreach.js header)' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) {
      return res.status(400).json({ ok: false, error: 'Body must be valid JSON' });
    }
  }
  body = body || {};
  // The legacy direct lead sends the buyer's identity to the dealer. Only offline previews remain supported.
  if (body.dryRun !== true) return res.status(410).json({ok:false,error:'Use the reviewed Moe negotiation flow.'});

  // --- Validation: never send without the essentials + consent. ---
  const missing = [];
  const buyer = body.buyer || {};
  if (!buyer.name || !String(buyer.name).trim()) missing.push('buyer.name');
  if (!buyer.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(buyer.email))) missing.push('buyer.email');
  const car = body.car || {};
  if (!car.year) missing.push('car.year');
  if (!car.make) missing.push('car.make');
  if (!car.model) missing.push('car.model');
  if (!car.vin) missing.push('car.vin');
  if (!car.url) missing.push('car.url');
  const dealer = car.dealer || {};
  if (!dealer.name) missing.push('car.dealer.name');
  if (body.consent !== true) missing.push('consent (buyer must authorise outreach)');
  if (missing.length) {
    return res.status(400).json({ ok: false, error: 'Missing required field(s): ' + missing.join(', ') });
  }
  // The name must be a real first AND last name — a first name alone
  // (or junk) makes the lead worthless to the dealer, so it is
  // rejected here even if a client let it through. The name is then
  // normalized once, so the email, the call script and the ADF lead
  // all carry the same clean customer name.
  if (!validRealName(buyer.name)) {
    return res.status(400).json({ ok: false, error: 'buyer.name must be the buyer’s real first and last name — dealers only work leads with a real name on them' });
  }
  buyer.name = String(buyer.name).trim().replace(/\s+/g, ' ');
  // Buyer's ZIP (Jon, Dec 3, 2026: "the email should have the buyers zip
  // code") — dealers need it for tax and fees on the out-the-door number.
  // Optional: a send never fails for a missing ZIP; only a clean 5-digit
  // ZIP is printed.
  const buyerZip = /^\d{5}$/.test(String(buyer.zip || '').trim())
    ? String(buyer.zip).trim() : '';

  // --- Dealer destination: a plain email address, a CRM intake
  // address, or neither. A known CRM intake address is a destination
  // on its own — the lead goes into their CRM and no general email is
  // needed. Follow-ups always take the plain path (see header).
  const dealerEmail = (body.dealerEmail || '').trim();
  const crmEntry = (body.type === 'followup') ? null
    : findCrmAddress({ name: dealer.name, email: dealerEmail });
  const channel = crmEntry ? 'crm' : 'email';
  if ((!dealerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(dealerEmail)) && !crmEntry) {
    const carLabel = [car.year, car.make, car.model, car.trim].filter(Boolean).join(' ');
    return res.status(422).json({
      ok: false,
      error: 'no_dealer_email',
      dealerName: dealer.name,
      dealerPhone: dealer.phone || null,
      callScript: 'Hi, my name is ' + buyer.name + '. I am interested in your '
        + carLabel + ' (VIN ' + car.vin + ', listed at $'
        + Number(car.price || 0).toLocaleString('en-US')
        + '). Could you confirm it is still available and give me your best out-the-door price? '
        + 'You can reach me at ' + buyer.email
        + (buyer.phone ? (' or ' + buyer.phone) : '') + '.',
    });
  }

  // --- Compose what goes out. Two channels, one destination each. ---
  // Voice matches the in-app draft (buildDealerEmail in the Moetiv app):
  // Moe introduces himself honestly as the buyer's AI assistant, everything
  // the dealer needs is in this one email, the buyer's terms are background
  // — never demands — and the ask is one polite "when you have a moment".
  // No grading, no lowballing, no urgency, no deadlines anywhere in
  // dealer-facing text.
  const carLabel = [car.year, car.make, car.model, car.trim].filter(Boolean).join(' ');
  const money = (n) => (n === undefined || n === null || n === '') ? '—'
    : '$' + Number(n).toLocaleString('en-US');
  const deal = body.deal || {};
  const trade = body.tradeIn || {};
  const first = String(buyer.name).split(' ')[0] || 'The buyer';
  const vinLabel = (/^[A-HJ-NPR-Z0-9]{17}$/.test(String(car.vin || ''))
    ? 'VIN ' + car.vin : 'Listing ref ' + car.vin);

  let subject;
  let text;
  let adfXml = null;

  // --- CRM lead path: the ADF/XML lead goes to the dealer's CRM intake
  // address as an application/xml attachment, with a short human-readable
  // body (the ADF 1.0 spec's multipart transfer method). One lead, one
  // destination — the plain email is NOT also sent.
  if (channel === 'crm') {
    try {
      adfXml = buildAdfLead(body);
    } catch (e) {
      return res.status(400).json({ ok: false, error: 'Could not build CRM lead: ' + e.message });
    }
    subject = 'Internet Lead: ' + buyer.name + ' — ' + carLabel;
    const crmLines = [];
    crmLines.push('Internet lead from Moetiv for ' + dealer.name + ' — ' + buyer.name
      + ' is interested in ' + carLabel + ' (' + vinLabel + ', listed at ' + money(car.price) + ').');
    crmLines.push('');
    crmLines.push('The ADF/XML lead is attached — please import it into your CRM. It carries the buyer’s contact details, the vehicle, their terms as background, and trade-in details.');
    const crmPhotoCount = Array.isArray(trade.photos)
      ? trade.photos.filter(function (p) { return p && typeof p.dataUrl === 'string'; }).slice(0, 10).length : 0;
    if (crmPhotoCount) crmLines.push('Trade-in photos are attached to this email for your appraisal.');
    crmLines.push('');
    crmLines.push('Reply to this email and it goes straight to ' + first + ' at ' + buyer.email
      + (buyer.phone ? ' — or call them at ' + buyer.phone : '') + '.');
    crmLines.push('');
    crmLines.push('— Moe, ' + buyer.name + '’s AI assistant, via Moetiv');
    text = crmLines.join('\n');
  } else {

  // How they'd like to buy — background, not demands.
  const termsLines = [];
  const structure = deal.type === 'cash' ? 'Cash'
    : (deal.type === 'lease' ? 'Lease' : 'Finance');
  if (structure === 'Cash') {
    termsLines.push(first + ' is paying cash'
      + (deal.cash ? ', with a budget of ' + money(deal.cash) : '') + '.');
  } else {
    const parts = [];
    if (deal.monthlyTarget) parts.push('about ' + money(deal.monthlyTarget) + '/mo');
    if (deal.down !== undefined && deal.down !== '' && deal.down !== null) parts.push(money(deal.down) + ' down');
    if (deal.termMonths) parts.push('over ' + deal.termMonths + ' months');
    if (parts.length) {
      termsLines.push('They’re hoping to ' + structure.toLowerCase() + ' at ' + parts.join(', ')
        + ' — sharing this only so your numbers land in the right ballpark.');
    } else if (deal.type) {
      termsLines.push('They’d like to ' + structure.toLowerCase()
        + ' and are open on the exact terms — your numbers will help them decide.');
    } else {
      termsLines.push('They haven’t locked in terms yet — your numbers will help them decide.');
    }
  }
  if (deal.maxOtd) {
    termsLines.push('For context, their out-the-door budget is around ' + money(deal.maxOtd) + '.');
  }

  // Trade-in, in the buyer's own numbers — no value put on it by us.
  const tradeLines = [];
  if (trade.hasTrade) {
    const tradeLabel = [trade.year, trade.make, trade.model].filter(Boolean).join(' ')
      || trade.description || 'Vehicle';
    tradeLines.push(tradeLabel + ' · VIN ' + (trade.vin || '—') + ' · '
      + (trade.mileage === undefined || trade.mileage === null ? '—' : Number(trade.mileage).toLocaleString('en-US')) + ' mi');
    tradeLines.push('Still owed: ' + (trade.owed ? money(trade.owed) : 'Not provided'));
    if (trade.condition) tradeLines.push('Condition, in the buyer’s words: ' + trade.condition);
    const photoCount = Array.isArray(trade.photos)
      ? trade.photos.filter(function (p) { return p && typeof p.dataUrl === 'string'; }).slice(0, 10).length : 0;
    if (photoCount) tradeLines.push(photoCount + ' photo(s) of the trade-in are attached to this email for your appraisal.');
    tradeLines.push('They haven’t put a value on it — that’s yours to set.');
  }

  // The one polite ask.
  const askLines = ['your best out-the-door price'];
  if (structure !== 'Cash') {
    askLines.push((deal.monthlyTarget || deal.down || deal.termMonths)
      ? 'the monthly payment on the terms above' : 'the monthly payment for financing');
  }
  if (trade.hasTrade) askLines.push('your appraisal of the trade-in');
  askLines.push('confirmation that the car is still available');

  const lines = [];
  lines.push('Hi ' + dealer.name + ' team,');
  lines.push('');
  lines.push('I’m Moe — I’m the AI assistant from Moetiv who helps ' + buyer.name
    + ' with their car search. ' + first + ' found the car below on your lot, liked it, and asked me to reach out with everything in one email, so you don’t have to chase down a single detail.');
  lines.push('');
  lines.push('THE CAR');
  lines.push(carLabel);
  lines.push('Listed at ' + money(car.price) + ' · '
    + (car.mileage === undefined || car.mileage === null ? 'Mileage: see listing' : Number(car.mileage).toLocaleString('en-US') + ' mi'));
  lines.push(vinLabel);
  lines.push('Listing: ' + car.url);
  lines.push('');
  lines.push('THE BUYER');
  lines.push(buyer.name + ' · ' + buyer.email + (buyer.phone ? ' · ' + buyer.phone : '') + (buyerZip ? ' · ZIP ' + buyerZip : ''));
  if (body.timeline) lines.push('Looking to buy: ' + body.timeline);
  lines.push('');
  lines.push('HOW THEY’D LIKE TO BUY — BACKGROUND, NOT DEMANDS');
  termsLines.forEach(function (x) { lines.push(x); });
  lines.push('');
  if (tradeLines.length) {
    lines.push('TRADE-IN');
    tradeLines.forEach(function (x) { lines.push(x); });
    lines.push('');
  } else {
    lines.push('No trade-in — a clean, simple deal.');
    lines.push('');
  }
  if (body.notes) {
    lines.push('A NOTE FROM ' + first.toUpperCase());
    lines.push(body.notes);
    lines.push('');
  }
  lines.push('WHEN YOU HAVE A MOMENT');
  lines.push('Could you send ' + first + ':');
  askLines.forEach(function (a, i) { lines.push((i + 1) + '. ' + a.charAt(0).toUpperCase() + a.slice(1) + '.'); });
  lines.push('');
  lines.push('No rush at all — whenever suits you. Just reply to this email and it goes straight to ' + first
    + ' at ' + buyer.email + '; you don’t need to go through me. ' + first
    + ' is happy to talk by phone' + (buyer.phone ? ' at ' + buyer.phone : '') + ' or come in, whichever is easiest for you.');
  lines.push('');
  lines.push('Thanks for your time — I hope this one’s an easy sale.');
  lines.push('Moe');
  lines.push(buyer.name + '’s AI assistant, via Moetiv');
  text = lines.join('\n');
  subject = 'A buyer for your ' + carLabel + ' (' + vinLabel + ') — meet ' + buyer.name;

  // --- Follow-up: the app sends its own follow-up draft (followupDraft).
  // Send that text, not a second copy of the first email. ---
  if (body.type === 'followup' && body.followupDraft
    && typeof body.followupDraft.subject === 'string'
    && typeof body.followupDraft.body === 'string'
    && body.followupDraft.subject.trim() && body.followupDraft.body.trim()) {
    subject = body.followupDraft.subject;
    text = body.followupDraft.body;
  }
  } // end plain-email branch

  // --- Trade-in photo attachments (data URLs -> base64), capped. ---
  const attachments = [];
  // CRM lead path: the ADF/XML lead rides first, as an application/xml
  // part (the ADF 1.0 spec's multipart transfer method). Trade-in photos
  // follow for the appraiser; the CRM parser reads the XML part.
  if (channel === 'crm' && adfXml) {
    attachments.push({
      filename: 'lead.xml',
      content: Buffer.from(adfXml, 'utf8').toString('base64'),
      content_type: 'application/xml',
    });
  }
  const photos = Array.isArray(trade.photos) ? trade.photos.slice(0, 10) : [];
  let photoBytes = 0;
  for (const p of photos) {
    if (!p || typeof p.dataUrl !== 'string') continue;
    const m = p.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) continue;
    const buf = Buffer.from(m[2], 'base64');
    photoBytes += buf.length;
    if (photoBytes > 10 * 1024 * 1024) break;
    attachments.push({ filename: p.name || 'trade-in-photo.jpg', content: m[2] });
  }

  const from = process.env.MOTIV_FROM_EMAIL || 'Moetiv <deals@moetiv.com>';
  const destination = channel === 'crm' ? crmEntry.crmEmail : dealerEmail;
  const emailPayload = {
    from: from,
    to: [destination],
    reply_to: buyer.email,
    cc: [buyer.email],
    subject: subject,
    text: text,
    attachments: attachments,
  };

  // --- Dry run: compose + return, send nothing. ---
  if (body.dryRun === true) {
    return res.status(200).json({
      ok: true,
      dryRun: true,
      channel: channel,
      ...(channel === 'crm' ? { crmEmail: crmEntry.crmEmail } : {}),
      email: {
        to: destination,
        from: from,
        replyTo: buyer.email,
        cc: [buyer.email],
        subject: subject,
        text: text,
        attachmentCount: attachments.length,
        ...(channel === 'crm' ? { adf: adfXml } : {}),
      },
    });
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    return res.status(503).json({ ok: false, error: 'Deal outreach is not configured yet (RESEND_API_KEY missing)' });
  }

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + resendKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(emailPayload),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(502).json({ ok: false, error: 'Email send failed (' + r.status + '): ' + (j.message || 'Resend error') });
    }
    return res.status(200).json({
      ok: true,
      sent: true,
      channel: channel,
      messageId: j.id || null,
      dealerEmail: dealerEmail || null,
      ...(channel === 'crm' ? { crmEmail: crmEntry.crmEmail } : {}),
      sentAt: new Date().toISOString(),
    });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Email send failed' });
  }
};
