// ADF/XML lead composer for Moetiv's CRM lead path.
//
// ADF (Auto-lead Data Format) 1.0 is the automotive industry's standard
// internet-lead format (final May 3, 2000; spec at adfxml.info). Dealers'
// CRMs (VinSolutions, eLead/CDK, DealerSocket, ProMax, ...) ingest ADF
// leads emailed to a per-rooftop intake address the CRM gives the store —
// e.g. VinSolutions: Settings > Lead Sources > ADF/XML Email; eLead:
// Administration > Lead Routing > Email Address. The intake address is
// provisioned per store and is NOT public, so Moetiv never guesses one:
// the directory (api/crm-directory.js) holds only verified addresses,
// and every other dealer falls back to the plain helpful email.
//
// Sending method (ADF 1.0 spec, transfer option 1): a multipart MIME
// email with one application/xml part carrying the lead, plus a short
// human-readable text part. Option 2 (the whole email body is the XML)
// is NOT used: the spec warns it does not support UTF-8, so a name
// like José arrives garbled.
//
// Element order and tag set follow the ADF 1.0 DTD exactly:
//   prospect (id*, requestdate, vehicle+, customer, vendor, provider?)
//   vehicle  (year, make, model, vin?, stock?, trim?, doors?, bodystyle?,
//             transmission?, odometer?, colorcombination*, imagetag?,
//             price?, pricecomments?, option*, finance?, comments?)
//   finance  (method, amount+, balance?) — method: cash | finance | lease;
//            amount type: downpayment | monthly | total, limit:
//            maximum | minimum | exact, currency ISO 4217.
//   customer (contact, timeframe?, comments?) — timeframe requires an
//            earliestdate and/or latestdate when present.
//   vendor   (vendorname, contact?)   provider (name, service, url, ...)
// Note: the spec's vehicle tag table mentions <condition>, but the DTD
// content model for <vehicle> does NOT include it — so trade-in
// condition goes in the customer <comments>, never as a <condition> tag.
//
// This module only composes XML from the packet the app already collects.
// It never invents a field: only real data from the packet is stated,
// optional fields are omitted when unknown, and missing required data
// throws instead of being guessed.
'use strict';

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function addDays(date, days) {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { full: parts[0] };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

// New vs used, from real data only: an explicit condition wins; otherwise
// a car with real mileage on it, or a past model year, is used. A brand-new
// listing (current year, ~0 miles) reads as new. Nothing is guessed beyond
// what the numbers already say.
function vehicleStatus(car) {
  const c = String(car.condition || car.status || '').toLowerCase();
  if (c === 'new') return 'new';
  if (c === 'used' || c === 'certified' || c === 'cpo') return 'used';
  const nowYear = new Date().getFullYear();
  if ((car.mileage !== undefined && car.mileage !== null && car.mileage !== '' && Number(car.mileage) > 500)
    || (car.year && Number(car.year) < nowYear)) return 'used';
  return 'new';
}

function mapTransmission(t) {
  const s = String(t || '').toLowerCase();
  if (/auto/.test(s)) return 'A';
  if (/manual/.test(s)) return 'M';
  return null;
}

// The buyer's timeline, translated into the ADF <timeframe> the spec
// requires: a description plus an earliestdate and/or latestdate. The
// dates are faithful translations of what the buyer actually said —
// "within a month" means within 30 days of the request — never a
// precision the buyer did not state. "Just browsing" carries no dates
// at all, so the whole timeframe element is omitted and the timeline
// is stated in <comments> instead.
function timeframeFor(timeline, now) {
  const t = String(timeline || '').replace(/[–—]/g, '-').trim().toLowerCase();
  const desc = String(timeline || '').trim();
  if (t === 'as soon as possible') {
    return { description: desc, earliestdate: ymd(now) };
  }
  if (t === 'within a month') {
    return { description: desc, latestdate: ymd(addDays(now, 30)) };
  }
  if (t === '1-3 months') {
    return { description: desc, earliestdate: ymd(addDays(now, 30)), latestdate: ymd(addDays(now, 90)) };
  }
  if (t === '3-6 months') {
    return { description: desc, earliestdate: ymd(addDays(now, 90)), latestdate: ymd(addDays(now, 180)) };
  }
  return null;
}

// Buyer's finance terms as standard ADF <finance> amounts. The monthly
// target and out-the-door budget are upper bounds the buyer hopes to
// stay under (limit="maximum"); the down payment is money they have
// (limit="exact"). Returns null when no terms are on file.
function financeBlock(deal) {
  const lines = [];
  const structure = deal.type === 'cash' ? 'Cash'
    : (deal.type === 'lease' ? 'Lease' : 'Finance');
  lines.push('<method>' + structure + '</method>');
  let any = false;
  const amount = (type, limit, value) => {
    if (value === undefined || value === null || value === '' || Number.isNaN(Number(value))) return;
    lines.push('<amount type="' + type + '" currency="USD" limit="' + limit + '">'
      + Math.round(Number(value)) + '</amount>');
    any = true;
  };
  if (structure === 'Cash') {
    amount('total', 'maximum', deal.cash);
  } else {
    amount('monthly', 'maximum', deal.monthlyTarget);
    amount('downpayment', 'exact', deal.down);
    amount('total', 'maximum', deal.maxOtd);
  }
  return any ? lines : null;
}

// Build the ADF/XML lead for one deal packet (same body shape as
// api/deal-outreach.js). Throws Error listing the missing required
// field(s) instead of inventing them.
function buildAdfLead(body) {
  body = body || {};
  const buyer = body.buyer || {};
  const car = body.car || {};
  const dealer = car.dealer || {};
  const deal = body.deal || {};
  const trade = body.tradeIn || {};

  const missing = [];
  if (!buyer.name || !String(buyer.name).trim()) missing.push('buyer.name');
  else {
    // The CRM lead needs a real first AND last name for its
    // <name part="first"> / <name part="last"> fields — a one-part
    // name is not guessed into a pair; it is missing data.
    const nmParts = splitName(buyer.name);
    if (!nmParts.first || !nmParts.last) missing.push('buyer.name (real first and last name required)');
  }
  if ((!buyer.email || !String(buyer.email).trim())
    && (!buyer.phone || !String(buyer.phone).trim())) missing.push('buyer.email or buyer.phone');
  if (!car.year) missing.push('car.year');
  if (!car.make) missing.push('car.make');
  if (!car.model) missing.push('car.model');
  if (!dealer.name) missing.push('car.dealer.name');
  if (missing.length) {
    throw new Error('ADF lead missing required field(s): ' + missing.join(', '));
  }

  const now = new Date();
  const leadId = 'MOETIV-' + now.toISOString().replace(/[-:.]/g, '').slice(0, 14)
    + '-' + Math.random().toString(16).slice(2, 6);
  const first = String(buyer.name).trim().split(/\s+/)[0] || 'The buyer';
  const carLabel = [car.year, car.make, car.model, car.trim].filter(Boolean).join(' ');
  const money = (n) => '$' + Number(n).toLocaleString('en-US');

  const L = [];
  L.push('<?xml version="1.0" encoding="UTF-8"?>');
  L.push('<?adf version="1.0"?>');
  L.push('<adf>');
  L.push('  <prospect status="new">');
  L.push('    <id sequence="1" source="Moetiv">' + escapeXml(leadId) + '</id>');
  L.push('    <requestdate>' + now.toISOString() + '</requestdate>');

  // Vehicle of interest — DTD order: year, make, model, vin, stock,
  // trim, bodystyle, transmission, odometer, colorcombination, price,
  // finance. (No <condition> here: the DTD does not allow it.)
  L.push('    <vehicle interest="buy" status="' + vehicleStatus(car) + '">');
  L.push('      <year>' + escapeXml(car.year) + '</year>');
  L.push('      <make>' + escapeXml(car.make) + '</make>');
  L.push('      <model>' + escapeXml(car.model) + '</model>');
  if (car.vin) L.push('      <vin>' + escapeXml(car.vin) + '</vin>');
  if (car.stock) L.push('      <stock>' + escapeXml(car.stock) + '</stock>');
  if (car.trim) L.push('      <trim>' + escapeXml(car.trim) + '</trim>');
  const bodyType = car.bodyType || car.body_type;
  if (bodyType) L.push('      <bodystyle>' + escapeXml(bodyType) + '</bodystyle>');
  const trans = mapTransmission(car.transmission);
  if (trans) L.push('      <transmission>' + trans + '</transmission>');
  if (car.mileage !== undefined && car.mileage !== null && car.mileage !== '') {
    L.push('      <odometer units="mi">' + escapeXml(Number(car.mileage)) + '</odometer>');
  }
  const extColor = car.exteriorColor || car.color;
  if (extColor) {
    L.push('      <colorcombination>');
    L.push('        <exteriorcolor>' + escapeXml(extColor) + '</exteriorcolor>');
    L.push('        <preference>1</preference>');
    L.push('      </colorcombination>');
  }
  if (car.price !== undefined && car.price !== null && car.price !== '') {
    L.push('      <price type="quote" currency="USD">' + escapeXml(Math.round(Number(car.price))) + '</price>');
  }
  const fin = financeBlock(deal);
  if (fin) {
    L.push('      <finance>');
    fin.forEach(function (x) { L.push('        ' + x); });
    L.push('      </finance>');
  }
  L.push('    </vehicle>');

  // Trade-in — same DTD order, no price and no condition tag (the DTD
  // allows neither here); condition and amount owed go in <comments>.
  if (trade.hasTrade) {
    const tradeLabel = [trade.year, trade.make, trade.model].filter(Boolean);
    if (tradeLabel.length) {
      L.push('    <vehicle interest="trade-in" status="used">');
      if (trade.year) L.push('      <year>' + escapeXml(trade.year) + '</year>');
      if (trade.make) L.push('      <make>' + escapeXml(trade.make) + '</make>');
      if (trade.model) L.push('      <model>' + escapeXml(trade.model) + '</model>');
      if (trade.vin) L.push('      <vin>' + escapeXml(trade.vin) + '</vin>');
      if (trade.mileage !== undefined && trade.mileage !== null && trade.mileage !== '') {
        L.push('      <odometer units="mi">' + escapeXml(Number(trade.mileage)) + '</odometer>');
      }
      L.push('    </vehicle>');
    }
  }

  // Customer — contact, timeframe (only when dates can be stated
  // honestly), and comments carrying Moe's intro, the terms as
  // background, and the trade-in detail.
  L.push('    <customer>');
  L.push('      <contact>');
  const nm = splitName(buyer.name);
  if (nm.full) {
    L.push('        <name part="full">' + escapeXml(nm.full) + '</name>');
  } else {
    L.push('        <name part="first">' + escapeXml(nm.first) + '</name>');
    if (nm.last) L.push('        <name part="last">' + escapeXml(nm.last) + '</name>');
  }
  if (buyer.email) L.push('        <email>' + escapeXml(buyer.email) + '</email>');
  if (buyer.phone) L.push('        <phone type="voice">' + escapeXml(buyer.phone) + '</phone>');
  L.push('      </contact>');
  const tf = timeframeFor(body.timeline, now);
  if (tf) {
    L.push('      <timeframe>');
    L.push('        <description>' + escapeXml(tf.description) + '</description>');
    if (tf.earliestdate) L.push('        <earliestdate>' + tf.earliestdate + '</earliestdate>');
    if (tf.latestdate) L.push('        <latestdate>' + tf.latestdate + '</latestdate>');
    L.push('      </timeframe>');
  }
  const commentLines = [];
  commentLines.push('I’m Moe — the AI assistant who helps ' + buyer.name
    + ' with their car search. ' + first + ' asked me to send this lead so the car and their details arrive together, in your system.');
  if (body.timeline) commentLines.push('Looking to buy: ' + body.timeline + '.');
  if (deal.type === 'cash') {
    commentLines.push('Paying cash'
      + (deal.cash ? ', with a budget of around ' + money(deal.cash) : '')
      + ' — background only, not a demand.');
  } else if (deal.monthlyTarget || (deal.down !== undefined && deal.down !== '' && deal.down !== null) || deal.maxOtd) {
    const parts = [];
    if (deal.monthlyTarget) parts.push('about ' + money(deal.monthlyTarget) + '/mo');
    if (deal.down !== undefined && deal.down !== '' && deal.down !== null) parts.push(money(deal.down) + ' down');
    if (deal.termMonths) parts.push('over ' + deal.termMonths + ' months');
    commentLines.push('Hoping to finance at ' + parts.join(', ')
      + ' — background only, so your numbers land in the right ballpark, not a demand.');
    if (deal.maxOtd) commentLines.push('Out-the-door budget is around ' + money(deal.maxOtd) + ' — context only.');
  }
  if (trade.hasTrade) {
    const tLabel = [trade.year, trade.make, trade.model].filter(Boolean).join(' ')
      || trade.description || 'Vehicle';
    const tParts = ['Trade-in: ' + tLabel];
    if (trade.mileage !== undefined && trade.mileage !== null && trade.mileage !== '') {
      tParts.push(Number(trade.mileage).toLocaleString('en-US') + ' mi');
    }
    if (trade.owed) tParts.push('still owes ' + money(trade.owed));
    if (trade.condition) tParts.push('condition, in the buyer’s words: ' + trade.condition);
    const photoCount = Array.isArray(trade.photos)
      ? trade.photos.filter(function (p) { return p && typeof p.dataUrl === 'string'; }).slice(0, 10).length : 0;
    commentLines.push(tParts.join(', ') + '. They haven’t put a value on it — that’s yours to set.'
      + (photoCount ? ' Trade-in photos are attached to this email.' : ''));
  }
  if (body.notes) commentLines.push('A note from ' + first + ': ' + body.notes);
  if (car.url) commentLines.push('Listing: ' + car.url);
  L.push('      <comments>' + escapeXml(commentLines.join('\n')) + '</comments>');
  L.push('    </customer>');

  // Vendor (dealer) and provider (Moetiv). No provider email: there is
  // no monitored provider inbox yet, so none is stated.
  L.push('    <vendor>');
  L.push('      <vendorname>' + escapeXml(dealer.name) + '</vendorname>');
  if (dealer.phone) {
    L.push('      <contact>');
    L.push('        <phone type="voice">' + escapeXml(dealer.phone) + '</phone>');
    L.push('      </contact>');
  }
  L.push('    </vendor>');
  L.push('    <provider>');
  L.push('      <name part="full">Moetiv</name>');
  L.push('      <service>Moetiv — AI car shopping assistant</service>');
  L.push('      <url>https://moetiv.com</url>');
  L.push('    </provider>');
  L.push('  </prospect>');
  L.push('</adf>');
  return L.join('\n');
}

// Well-formedness check for the subset of XML we generate: balanced
// tags, straight-quoted attributes, no bare "&" outside a valid entity
// reference, exactly one <adf> root, nothing but whitespace outside it.
// Returns { ok: true } or { ok: false, error }.
function validateAdfXml(xml) {
  if (typeof xml !== 'string' || !xml) return { ok: false, error: 'Empty document' };
  let i = 0;
  const n = xml.length;
  const stack = [];
  let rootSeen = false;
  let rootClosed = false;
  while (i < n) {
    if (xml[i] === '<') {
      if (xml.startsWith('<!--', i)) {
        const e = xml.indexOf('-->', i + 4);
        if (e === -1) return { ok: false, error: 'Unclosed comment' };
        i = e + 3;
        continue;
      }
      if (xml.startsWith('<?', i)) {
        const e = xml.indexOf('?>', i + 2);
        if (e === -1) return { ok: false, error: 'Unclosed processing instruction' };
        i = e + 2;
        continue;
      }
      if (xml.startsWith('<!', i)) {
        const e = xml.indexOf('>', i + 2);
        if (e === -1) return { ok: false, error: 'Unclosed declaration' };
        i = e + 1;
        continue;
      }
      if (xml.startsWith('</', i)) {
        const e = xml.indexOf('>', i + 2);
        if (e === -1) return { ok: false, error: 'Unclosed closing tag' };
        const name = xml.slice(i + 2, e).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name)) {
          return { ok: false, error: 'Bad closing tag name: ' + name };
        }
        const open = stack.pop();
        if (open !== name) {
          return { ok: false, error: 'Mismatched tag: expected </' + open + '> but found </' + name + '>' };
        }
        if (stack.length === 0) rootClosed = true;
        i = e + 1;
        continue;
      }
      const e = xml.indexOf('>', i + 1);
      if (e === -1) return { ok: false, error: 'Unclosed tag' };
      let inner = xml.slice(i + 1, e);
      const selfClosing = /\/\s*$/.test(inner);
      if (selfClosing) inner = inner.replace(/\/\s*$/, '');
      const m = inner.match(/^\s*([A-Za-z_][A-Za-z0-9_.:-]*)/);
      if (!m) return { ok: false, error: 'Bad tag: <' + inner + '>' };
      const name = m[1];
      const rest = inner.slice(m[0].length);
      let q = null;
      for (let k = 0; k < rest.length; k++) {
        const ch = rest[k];
        if (q) { if (ch === q) q = null; }
        else if (ch === '"' || ch === "'") q = ch;
      }
      if (q) return { ok: false, error: 'Unbalanced quote in <' + name + '>' };
      if (rootClosed) return { ok: false, error: 'Content after root element' };
      if (!rootSeen) {
        rootSeen = true;
        if (name !== 'adf') return { ok: false, error: 'Root element must be <adf>, found <' + name + '>' };
      }
      if (!selfClosing) stack.push(name);
      i = e + 1;
      continue;
    }
    const lt = xml.indexOf('<', i);
    const text = lt === -1 ? xml.slice(i) : xml.slice(i, lt);
    if (!rootSeen && text.trim()) return { ok: false, error: 'Text before root element' };
    if (rootClosed && text.trim()) return { ok: false, error: 'Text after root element' };
    let j = 0;
    while ((j = text.indexOf('&', j)) !== -1) {
      const semi = text.indexOf(';', j);
      const ref = semi === -1 ? '' : text.slice(j + 1, semi);
      if (!/^(amp|lt|gt|quot|apos|#\d+|#x[0-9A-Fa-f]+)$/.test(ref)) {
        return { ok: false, error: 'Bare or invalid entity reference in text: &' + ref };
      }
      j = semi + 1;
    }
    i = lt === -1 ? n : lt;
  }
  if (stack.length) return { ok: false, error: 'Unclosed element(s): ' + stack.join(', ') };
  if (!rootSeen) return { ok: false, error: 'No root element' };
  return { ok: true };
}

module.exports = { buildAdfLead, validateAdfXml, escapeXml };
