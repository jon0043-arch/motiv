# Motiv — AI deal outreach (v1, email-first)

The app's "Let Motiv do the legwork" concierge collects the buyer's background
and, only with the buyer's explicit consent, asks the server to email the
dealer on the buyer's behalf. No firm offers, no invented trade-in values,
no claim a deal is closed — the email asks the dealer for their best price,
a trade-in appraisal, and availability, and asks them to reply to the buyer.

## CRM lead path (ADF/XML) — added 2026-11-28

Dealers will send an estimate, but only if the customer is in their
CRM — so Moe's real job is putting the buyer INTO the CRM, not just
emailing. The mechanism is ADF/XML, the automotive industry's standard
internet-lead format (ADF 1.0, final May 3, 2000; spec at adfxml.info):
the lead is emailed to the per-rooftop intake address the dealer's CRM
gives the store, and the CRM files it as an internet lead for the BDC
to work.

- `api/adf-lead.js` composes the ADF lead from the deal packet — buyer
  contact, vehicle of interest (year/make/model/VIN/stock/trim/mileage/
  listed price + finance terms as background), trade-in vehicle,
  timeline, vendor (dealer), provider (Moetiv). Only real packet data,
  never invented; missing required data throws instead of guessing.
  Element order and tags follow the ADF 1.0 DTD exactly.
- `api/crm-directory.js` holds the verified CRM intake addresses and
  the lookup. **Seed state: ZERO verified addresses.** Intake addresses
  are provisioned per store by the CRM vendor (VinSolutions: Settings >
  Lead Sources > ADF/XML Email; eLead: Administration > Lead Routing >
  Email Address; DealerSocket: Admin > Lead Sources > Intake Email) and
  are NOT published anywhere — no intake address was found publicly
  documented for any top-20 dealer. An address enters the directory
  only when the dealer (or Jon, working with the dealer) supplies it.
  Never guess one.
- Sending method (ADF spec transfer option 1): multipart MIME email
  with the lead as an `application/xml` attachment (`lead.xml`) plus a
  short human-readable body. The plain-body method is NOT used (the
  spec warns it does not support UTF-8). Trade-in photos ride along
  for the appraiser. Reply-To is the buyer; the buyer is CC'd.
- `POST /api/deal-outreach` resolves the channel server-side: CRM
  intake address on file → `channel: "crm"` (dryRun returns `crmEmail`
  and the composed `adf`); otherwise the plain helpful email,
  `channel: "email"`. One lead, one destination — the plain email is
  NOT also sent on the CRM path. Follow-ups always use the plain path
  (a follow-up is not a new lead). If neither a dealer email nor a CRM
  address is known, the endpoint still returns 422 `no_dealer_email`
  with the call script.

## Server endpoint

`POST /api/deal-outreach` — see the header comment in `api/deal-outreach.js`
for the full request body. Required: buyer name + email, target car
(year/make/model/VIN/listing URL/dealer name), `dealerEmail`, and
`consent: true`.

- `dealerEmail` is required and is **never guessed**. If no dealer email is
  known, the endpoint returns HTTP 422 `no_dealer_email` with the dealer
  phone and a call script, and the app shows "Needs dealer email — call
  instead". CarGurus listings carry no dealer email, so the app/server must
  get it from the dealer's public website, or fall back to phone.
- `dryRun: true` composes the email and returns it without sending — use it
  for testing. No real dealer is emailed in a dry run.
- Trade-in photos arrive as data URLs in the packet and are sent as email
  attachments (max 10 photos / 10 MB total).
- Reply-To is the buyer's email; the buyer is CC'd. Deal status in the app:
  Drafted → Sent (date/time + dealer contact used) → Awaiting reply →
  Reply received / Follow-up sent. Follow-ups are drafted, not auto-sent, in v1.

## Vercel env vars (Jon's step — not in this repo)

| Variable | Purpose |
| --- | --- |
| `API_SH_KEY` | Live CarGurus search (`api/search.js`) — already documented |
| `RESEND_API_KEY` | Sending dealer emails (`api/deal-outreach.js`) — from resend.com, API Keys |
| `MOTIV_FROM_EMAIL` | Optional sender, e.g. `Motiv <deals@motiv.app>` — the domain must be verified in Resend, otherwise Resend will reject the send. Default if unset: `Motiv <deals@motiv.app>` |

## Vercel setup (Jon's step)

1. In Vercel, open the Motiv project (imported from `jon0043-arch/motiv`),
   deploy it.
2. Settings → Environment Variables → add `RESEND_API_KEY` (and
   `API_SH_KEY` if not already there) for Production, then redeploy.
3. The app's server URL (set in More → Live Inventory Feed / deal settings)
   is the Vercel URL, e.g. `https://motiv-xxxx.vercel.app`. The app calls
   `{serverUrl}/api/search` for live search and `{serverUrl}/api/deal-outreach`
   for deal outreach. With no server URL configured the app honestly says
   "Server not connected — packet saved, share it yourself" and never claims
   it sent anything.

## Test (no real email sent)

```bash
node --check api/deal-outreach.js
# Dry run with node (no RESEND_API_KEY needed):
node -e "const fn=require('./api/deal-outreach.js'); const req={method:'POST',body:{buyer:{name:'Test Buyer',email:'buyer@example.com'},car:{year:2025,make:'Toyota',model:'RAV4',vin:'TESTVIN123',url:'https://www.cargurus.com/Cars/listing/123',dealer:{name:'Test Motors',phone:'(215) 555-0100'}},dealerEmail:'sales@testmotors.example',consent:true,dryRun:true}}; const res={setHeader(){},status(c){this.c=c;return this},json(o){console.log(JSON.stringify(o,null,2))}}; fn(req,res);"
```
