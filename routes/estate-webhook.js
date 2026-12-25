// Estate (e-statee.com) webhook — direction: Estate → Masar.
//
// Estate calls this to notify Masar of an attention request (interest) whose
// customer may need to be contacted by the AI agent. On a valid, new event
// Masar:
//   1. records the event (de-dup on a synthesized event key — Estate retries
//      after a non-200, and may re-send the same update),
//   2. if auto-contact is enabled for the company AND this request hasn't been
//      contacted before, creates a one-contact outbound campaign that dials the
//      customer; the Estate request_id rides in the contact's `variables` so the
//      end-of-call hook (services/estate.recordFollowUp) reports the outcome
//      back via follow-ups/store.
//
// Delivery contract: once the X-Webhook-Secret is valid, Masar ACKs 200 for
// EVERY delivery and does all validation/routing out of band. Incomplete
// payloads (null project_code, missing phone, …) are stored and/or logged and
// skipped — never rejected with a 4xx — so Estate doesn't retry forever and the
// connectivity test passes cleanly. Only a bad/missing secret returns 401.
//
// Auto-contact is OFF by default: with ESTATE_AUTO_CONTACT unset, a lead is
// stored and logged but NO call is placed — so the endpoint can be tested for
// connectivity first, then dialling enabled per company.
//
// Estate's real payload (flat), values may be empty / arrays sent as strings:
//   {
//     "phone": "+9665XXXXXXXX", "status": "new", "unit_name": null,
//     "created_at": "...", "request_id": "14408", "updated_at": "...",
//     "project_code": "[\"W-38\"]", "project_name": "[\"وكن\"]",
//     "customer_name": "test", "property_type": "",
//     "interest_status": "", "last_follow_up_status": ""
//   }
// A single request may reference BOTH Maheer (M) and Wakan (W) projects, so the
// company is resolved from the project-code PREFIX, never a company_id field.
//
// Env:
//   ESTATE_WEBHOOK_SECRET    — the key Estate sends in `X-Webhook-Secret`
//                              (legacy `X-Masar-Webhook-Key` still accepted).
//   ESTATE_COMPANY_BY_LETTER — "M:co-hn0tjc,W:co-q3fr3k" (default). Maps a
//                              project-code prefix letter to a company id.
//   ESTATE_AUTO_CONTACT      — comma-separated company ids allowed to auto-dial,
//                              or "all". Unset/empty = no auto-dial (safe).
//
// IMPORTANT: this router must be mounted in server.js BEFORE the global
// `app.use('/api', requireAuth)`, otherwise the dashboard auth middleware
// answers 401 { error: 'unauthenticated' } before the request ever reaches here.
const express = require('express');
const crypto = require('crypto');

const router = express.Router();

// Constant-time compare of the webhook key against the configured secret.
// Accepts Estate's proposed header `X-Webhook-Secret`, and the legacy
// `X-Masar-Webhook-Key` for backward compatibility.
function validKey(req) {
  const secret = String(process.env.ESTATE_WEBHOOK_SECRET || '');
  const sent = String(req.get('x-webhook-secret') || req.get('x-masar-webhook-key') || '');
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

// Estate sends project_code as a JSON-stringified array ("[\"W-38\"]"), but may
// also send a plain string, a real array, or null. Normalise to an array.
function projectCodes(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map((c) => String(c).trim()).filter(Boolean);
  const s = String(raw).trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const a = JSON.parse(s);
      if (Array.isArray(a)) return a.map((c) => String(c).trim()).filter(Boolean);
      return [String(a).trim()].filter(Boolean);
    } catch { /* fall through to treat as a plain code */ }
  }
  return [s];
}

// "W-38" → "W". The leading letter is the company prefix.
function letterOf(code) {
  const m = String(code).trim().match(/^([A-Za-z])/);
  return m ? m[1].toUpperCase() : null;
}

// Prefix letter → company id, from ESTATE_COMPANY_BY_LETTER (with a safe default
// for Maheer (M) and Wakan (W)).
function companyIdForLetter(letter) {
  const raw = String(process.env.ESTATE_COMPANY_BY_LETTER || 'M:co-hn0tjc,W:co-q3fr3k');
  const map = {};
  raw.split(',').forEach((pair) => {
    const [l, id] = pair.split(':').map((s) => (s || '').trim());
    if (l && id) map[l.toUpperCase()] = id;
  });
  return map[String(letter || '').toUpperCase()] || null;
}

// All distinct company ids a request touches, via its project-code prefixes.
function companyIdsFor(body) {
  const direct = String(body?.company_id || '').trim(); // legacy / explicit override
  if (direct) return [direct];
  const letters = [...new Set(projectCodes(body?.project_code).map(letterOf).filter(Boolean))];
  return [...new Set(letters.map(companyIdForLetter).filter(Boolean))];
}

// Read the customer phone from either the flat Estate shape or the legacy nested
// one. "966501234567" / "0501234567" / "+9665…" → E.164 "+9665…", or null.
function customerPhone(body) {
  return toE164(body?.phone ?? body?.customer?.phone);
}
function customerName(body) {
  const n = body?.customer_name ?? body?.customer?.name ?? '';
  return String(n).slice(0, 80) || null;
}
function requestStatus(body) {
  return String(body?.status ?? body?.request_status ?? '');
}

function toE164(raw) {
  let p = String(raw || '').replace(/[\s-]/g, '');
  if (/^0?5\d{8}$/.test(p)) p = `+966${p.replace(/^0/, '')}`;
  else if (/^9665\d{8}$/.test(p)) p = `+${p}`;
  else if (/^966\d{8,9}$/.test(p)) p = `+${p}`;
  else if (/^\+/.test(p)) { /* already prefixed */ }
  else if (/^\d{8,15}$/.test(p)) p = `+${p}`;
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

// A stable key for de-dup. Estate sends no event_id, so synthesize one from the
// request and the moment it changed: the same update re-delivered is deduped,
// a genuine later update (new updated_at) is processed.
function eventKeyOf(body) {
  const rid = String(body?.request_id ?? '');
  const stamp = String(body?.updated_at || body?.created_at || requestStatus(body) || '');
  return `${rid}:${stamp}`;
}

// Which fields are missing for a lead to be fully actionable. Used only for
// logging now — the webhook ACKs 200 regardless and skips what it can't use.
function missingFields(body) {
  const b = body || {};
  const out = [];
  if (!b.request_id && b.request_id !== 0) out.push('request_id');
  if (!requestStatus(b)) out.push('status');
  if (!customerPhone(b)) out.push('phone');
  if (!companyIdsFor(b).length) out.push('project_code (W-/M- prefix)');
  return out;
}

// Is the company allowed to auto-dial? OFF unless its id is in ESTATE_AUTO_CONTACT
// (or the list is "all").
function autoContactAllowed(companyId) {
  const raw = String(process.env.ESTATE_AUTO_CONTACT || '').trim();
  if (!raw) return false;
  if (raw.toLowerCase() === 'all') return true;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(String(companyId));
}

// Estate asks us NOT to re-contact on every update. Contact only when the
// request looks like it still needs a first touch: no follow-up recorded yet,
// and the status isn't a terminal one. (Auto-contact is also gated per company
// and on "not already contacted this request_id" below.)
function needsFirstContact(body) {
  const done = String(body?.last_follow_up_status || '').trim();
  if (done) return false; // a follow-up was already logged → don't re-dial
  const st = requestStatus(body).toLowerCase();
  const terminal = ['closed', 'done', 'cancelled', 'canceled', 'completed', 'rejected'];
  return !terminal.includes(st);
}

// Create a one-contact outbound campaign for this lead. Runs pinned to the
// company's tenant so the FORCE-RLS campaign tables accept the insert. Returns
// the campaign id, or null.
async function createLeadCampaign(company, body) {
  const { sql } = require('../db');
  const { encryptField } = require('../lib/pii');
  const phone = customerPhone(body);
  if (!phone) {
    console.warn('[estate-webhook] unusable customer phone — no campaign', { requestId: body?.request_id });
    return null;
  }
  const requestId = String(body.request_id);
  const name = customerName(body);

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
  const estate = require('../services/estate');
  const cfg = estate.settingsOf(company);
  const contactInsert = await sql.insertCampaignContact.run({
    campaign_id: campaignId,
    company_id : company.id,
    phone      : encryptField(phone),
    name,
    variables  : JSON.stringify({
      source               : 'estate',
      estate_request_id    : requestId,
      estate_request_status: requestStatus(body),
      // The dedicated prompt for Estate callbacks, when the company set one. The
      // outbound call uses it instead of the agent's default (wired in stage 3).
      ...(cfg.callbackPrompt ? { estate_callback_prompt: cfg.callbackPrompt } : {}),
    }),
  });
  // Hold the first dial until callbackDelayMin minutes from now (default 15), so
  // the customer isn't called the instant Estate sends the lead.
  const contactId = Number(contactInsert?.lastInsertRowid);
  const delayMin = Number(cfg.callbackDelayMin) || 0;
  if (contactId && delayMin > 0) {
    const notBefore = new Date(Date.now() + delayMin * 60 * 1000).toISOString();
    await sql.setContactNotBefore.run({ not_before: notBefore, id: contactId });
  }
  await sql.startCampaign.run(campaignId);
  return campaignId;
}

// Out-of-band processing after the 200 ack. Never throws into the response.
// Validates and routes here; incomplete payloads are logged and skipped.
async function handleEstateLead(body) {
  const { get, run } = require('../db');
  const requestId = String(body?.request_id || '').trim();
  if (!requestId) {
    console.warn('[estate-webhook] no request_id — ignoring', { phone: body?.phone });
    return;
  }
  const eventId = eventKeyOf(body);

  // De-dup: Estate retries after a non-200/timeout, and re-sends the same update.
  if (await get('SELECT 1 AS x FROM estate_webhook_events WHERE event_id = ?', [eventId])) {
    console.log('[estate-webhook] duplicate event — skipping', eventId);
    return;
  }

  const companyIds = companyIdsFor(body);
  const companyId = companyIds[0] || null; // contact under the first company
  if (companyIds.length > 1) {
    console.log('[estate-webhook] request spans multiple companies — contacting under first', { requestId, companyIds });
  }

  // Record the event first (idempotent), so a crash before/after the campaign
  // never re-dials. ON CONFLICT covers a rare simultaneous double-delivery.
  await run(
    `INSERT INTO estate_webhook_events (event_id, company_id, request_id)
       VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    [eventId, companyId, requestId],
  );

  if (!companyId) {
    console.warn('[estate-webhook] no company for project_code — stored only', { requestId, project_code: body?.project_code });
    return;
  }

  const { loadCompany } = require('../companies');
  const company = await loadCompany(companyId);
  if (!company) {
    console.warn('[estate-webhook] unknown company — stored only', companyId);
    return;
  }

  const estate = require('../services/estate');
  const estateCfg = estate.settingsOf(company);
  if (!estateCfg.enabled) {
    console.log('[estate-webhook] Estate integration off for company — stored only', companyId);
    return;
  }
  // Auto-contact is gated by the per-company toggle (the dashboard button), OR —
  // for backward compatibility — the legacy ESTATE_AUTO_CONTACT env switch.
  if (!estateCfg.autoContact && !autoContactAllowed(companyId)) {
    console.log('[estate-webhook] auto-contact disabled — stored only', { companyId, requestId });
    return;
  }
  if (!needsFirstContact(body)) {
    console.log('[estate-webhook] status/follow-up says no contact needed — stored only', { requestId, status: requestStatus(body) });
    return;
  }
  if (!customerPhone(body)) {
    console.warn('[estate-webhook] no usable phone — stored only', { requestId });
    return;
  }
  // Don't re-dial a request we've already created a call for (Estate updates it
  // many times; we contact once).
  const prior = await get(
    'SELECT 1 AS x FROM estate_webhook_events WHERE request_id = ? AND campaign_id IS NOT NULL LIMIT 1',
    [requestId],
  );
  if (prior) {
    console.log('[estate-webhook] request already contacted — stored only', requestId);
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

// POST — an attention request to (maybe) contact. ACK 200 for any authenticated
// delivery; validate/route out of band (incomplete payloads are logged + skipped).
router.post('/', (req, res) => {
  if (!validKey(req)) {
    console.warn('[estate-webhook] rejected: invalid or missing webhook secret');
    return res.sendStatus(401);
  }
  const body = req.body || {};
  const missing = missingFields(body);
  if (missing.length) {
    console.warn('[estate-webhook] accepted but incomplete — will store/skip:', missing.join(', '));
  }
  // Acknowledge first so Estate does not retry, then process out of band.
  res.status(200).json({ status: true, received: String(body.request_id || '') });
  handleEstateLead(body).catch((e) => console.error('[estate-webhook] handler error:', e.message));
});

module.exports = {
  router,
  toE164,
  autoContactAllowed,
  missingFields,
  projectCodes,
  companyIdsFor,
  eventKeyOf,
  needsFirstContact,
};
