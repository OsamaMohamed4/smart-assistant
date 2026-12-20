// Estate (e-statee.com) webhook — direction: Estate → Masar.
//
// Estate calls this to notify Masar of an attention request whose customer
// should be contacted by the AI agent. On a valid, new event Masar:
//   1. records the event (de-dup on event_id — Estate retries after our 200),
//   2. if auto-contact is enabled for the company, creates a one-contact
//      outbound campaign that dials the customer; the Estate request_id rides in
//      the contact's `variables` so the end-of-call hook (services/estate.
//      recordFollowUp) can report the outcome back via follow-ups/store.
//
// Auto-contact is OFF by default: with ESTATE_AUTO_CONTACT unset, a lead is
// stored and logged but NO call is placed — so the endpoint can be tested for
// connectivity first, then dialling enabled per company.
//
// Env:
//   ESTATE_WEBHOOK_SECRET — the key Estate sends in `X-Masar-Webhook-Key`.
//   ESTATE_AUTO_CONTACT   — comma-separated company ids allowed to auto-dial,
//                           or "all". Unset/empty = no auto-dial (safe default).
//
// Mounted at /api/v1/integrations/estate/webhook (see server.js). The global
// express.json() already parses req.body.
const express = require('express');
const crypto = require('crypto');

const router = express.Router();

// A constant-time compare of the webhook key against the configured secret.
function validKey(req) {
  const secret = String(process.env.ESTATE_WEBHOOK_SECRET || '');
  const sent = String(req.get('x-masar-webhook-key') || '');
  if (!secret || !sent) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// The fields Estate must send for a lead to be actionable. Missing ones are a
// client error (400, no retry), not a transient failure.
function missingFields(body) {
  const b = body || {};
  const out = [];
  if (!b.event_id) out.push('event_id');
  if (!b.company_id) out.push('company_id');
  if (!b.request_id && b.request_id !== 0) out.push('request_id');
  if (!b.request_status) out.push('request_status');
  if (!b.customer || !b.customer.phone) out.push('customer.phone');
  return out;
}

// Is the company allowed to auto-dial? OFF unless its id is listed in
// ESTATE_AUTO_CONTACT (or the list is "all").
function autoContactAllowed(companyId) {
  const raw = String(process.env.ESTATE_AUTO_CONTACT || '').trim();
  if (!raw) return false;
  if (raw.toLowerCase() === 'all') return true;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(String(companyId));
}

// "966501234567" / "0501234567" / "+9665…" → E.164 "+9665…", or null.
function toE164(raw) {
  let p = String(raw || '').replace(/[\s-]/g, '');
  if (/^0?5\d{8}$/.test(p)) p = `+966${p.replace(/^0/, '')}`;
  else if (/^9665\d{8}$/.test(p)) p = `+${p}`;
  else if (/^966\d{8,9}$/.test(p)) p = `+${p}`;
  else if (/^\d{8,15}$/.test(p)) p = `+${p}`;
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

// Create a one-contact outbound campaign for this lead. Runs pinned to the
// company's tenant so the FORCE-RLS campaign tables accept the insert (the same
// context the campaign worker ticks under). Returns the campaign id, or null.
async function createLeadCampaign(company, body) {
  const { sql } = require('../db');
  const { encryptField } = require('../lib/pii');
  const phone = toE164(body?.customer?.phone);
  if (!phone) {
    console.warn('[estate-webhook] unusable customer phone — no campaign', { requestId: body?.request_id });
    return null;
  }
  const requestId = String(body.request_id);
  const name = String(body?.customer?.name || '').slice(0, 80) || null;
  const pref = body?.preferred_contact || {};
  const preferred = `${pref.date || ''} ${pref.time || ''}`.trim();

  const insert = await sql.insertCampaign.run({
    company_id     : company.id,
    name           : `Estate: طلب ${requestId}`.slice(0, 120),
    start_hour     : 10,
    start_minute   : 0,
    end_hour       : 21,
    end_minute     : 0,
    max_concurrent : 1,
    max_attempts   : 2,
    retry_delay_min: 60,
    created_by     : 'estate-webhook',
  });
  const campaignId = Number(insert.lastInsertRowid);
  await sql.insertCampaignContact.run({
    campaign_id: campaignId,
    company_id : company.id,
    phone      : encryptField(phone),
    name,
    variables  : JSON.stringify({
      source               : 'estate',
      estate_request_id    : requestId,
      estate_request_status: String(body.request_status || ''),
      ...(preferred ? { preferred_contact: preferred } : {}),
    }),
  });
  await sql.startCampaign.run(campaignId);
  return campaignId;
}

// Out-of-band processing after the 200 ack. Never throws into the response.
async function handleEstateLead(body) {
  const { get, run } = require('../db');
  const eventId = String(body.event_id);

  // De-dup: Estate retries after a non-200 or timeout, and we already acked.
  if (await get('SELECT 1 AS x FROM estate_webhook_events WHERE event_id = ?', [eventId])) {
    console.log('[estate-webhook] duplicate event — skipping', eventId);
    return;
  }

  const companyId = String(body.company_id || '').trim();
  const requestId = String(body.request_id);

  // Record the event first (idempotent), so a crash before/after the campaign
  // never re-dials. ON CONFLICT covers the rare simultaneous double-delivery.
  await run(
    `INSERT INTO estate_webhook_events (event_id, company_id, request_id)
       VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    [eventId, companyId || null, requestId],
  );

  const { loadCompany } = require('../companies');
  const company = companyId ? await loadCompany(companyId) : null;
  if (!company) {
    console.warn('[estate-webhook] unknown company_id — stored only', companyId);
    return;
  }

  const estate = require('../services/estate');
  if (!estate.settingsOf(company).enabled) {
    console.log('[estate-webhook] Estate integration off for company — stored only', companyId);
    return;
  }
  if (!autoContactAllowed(companyId)) {
    console.log('[estate-webhook] auto-contact disabled — stored only', { companyId, requestId });
    return;
  }

  // Create the outbound call under the company's tenant context (FORCE-RLS).
  const { runWithContext } = require('../lib/tenant-context');
  const campaignId = await runWithContext(
    { bypass: false, companyId: company.id },
    () => createLeadCampaign(company, body),
  );
  if (campaignId != null) {
    await run('UPDATE estate_webhook_events SET campaign_id = ? WHERE event_id = ?', [campaignId, eventId]);
    console.log('[estate-webhook] lead campaign created', { eventId, companyId, requestId, campaignId });
  }
}

// GET — a reachability check for Estate.
router.get('/', (req, res) => {
  if (!validKey(req)) return res.sendStatus(401);
  return res.status(200).json({ status: true, service: 'estate-webhook', ready: true });
});

// POST — an attention request to contact.
router.post('/', (req, res) => {
  if (!validKey(req)) {
    console.warn('[estate-webhook] rejected: invalid or missing X-Masar-Webhook-Key');
    return res.sendStatus(401);
  }
  const body = req.body || {};
  const missing = missingFields(body);
  if (missing.length) {
    console.warn('[estate-webhook] rejected: missing fields', missing.join(', '));
    return res.status(400).json({ status: false, error: `missing: ${missing.join(', ')}` });
  }

  // Acknowledge first so Estate does not retry, then process out of band.
  res.status(200).json({ status: true, received: String(body.event_id) });
  handleEstateLead(body).catch((e) => console.error('[estate-webhook] handler error:', e.message));
});

module.exports = { router, toE164, autoContactAllowed, missingFields };
