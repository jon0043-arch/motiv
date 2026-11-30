// Dealer CRM intake-address directory for Moetiv's CRM lead path.
//
// A dealer's CRM (VinSolutions, eLead/CDK, DealerSocket, ProMax, ...)
// gives each rooftop its own ADF/XML intake email address — the address
// the CRM watches for internet leads. Where to find it, per store:
//   VinSolutions:  Settings > Lead Sources > ADF/XML Email
//   eLead / CDK:   Administration > Lead Routing > Email Address
//   DealerSocket:  Admin > Lead Sources > Intake Email
//   ProMax:        Setup > Internet Settings > ADF Email
//   Others:        ask the CRM's support team or account rep for the
//                  store's ADF/XML lead email.
// That address is provisioned per store and is NOT published anywhere:
// no dealer publishes its CRM intake address on its website, and no
// intake address was found publicly documented for any dealer in the
// top 20 by deck volume (4 of those 20 have a general inbox email, 12
// are form-only — those are public contact inboxes, NOT CRM intake
// addresses, and sending ADF to one would only land as an unreadable
// attachment in a general inbox, never in the CRM).
//
// So this directory starts EMPTY — and that is the honest state:
//   verified CRM intake addresses on file: 0 of ~285 deck dealers.
// An address enters this file only when the dealer (or Jon, working
// with the dealer) supplies it. NEVER guess an address: a guessed
// address either bounces or, worse, files the buyer's lead in the
// wrong store's CRM.
//
// To add a dealer, append one row:
//   { name: 'Dealer Name exactly as it appears on the listing',
//     crmEmail: 'the-intake-address-their-crm-gave-them',
//     source: 'Dealer-supplied, 2026-11-29',
//     verified: '2026-11-29' }
// Lookup matches on the normalized dealer name first; `domain` is an
// optional second key — the domain of the dealer's known general email
// (e.g. a group whose rooftops share one CRM intake domain). Either
// key must be an exact match; a near-match is NOT a match.
'use strict';

// Verified CRM intake addresses. Empty at launch — see the header.
const CRM_ADDRESSES = [];

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// opts: { name: dealer name as on the listing, email: dealer's known
// general email (optional, used only for its domain) }.
// Returns the directory row, or null when no verified address is on
// file for this dealer. Never returns a guessed address.
function findCrmAddress(opts) {
  opts = opts || {};
  const name = norm(opts.name);
  const email = String(opts.email || '').toLowerCase().trim();
  const domain = email.indexOf('@') !== -1 ? email.split('@')[1] : '';
  for (const row of CRM_ADDRESSES) {
    if (!row || !row.crmEmail) continue;
    if (name && norm(row.name) === name) return row;
    if (domain && row.domain && String(row.domain).toLowerCase() === domain) return row;
  }
  return null;
}

module.exports = { CRM_ADDRESSES, findCrmAddress };
