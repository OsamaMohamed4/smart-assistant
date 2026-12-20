// Estate (e-statee.com) webhook — direction: Estate → Masar.
//
// Estate calls this to notify Masar of an attention request whose customer
// should be contacted by the AI agent. Step 1 of the integration: accept the
// POST with a valid key, acknowledge fast (200), and record what arrives so we
// can watch live events during Estate's test. Resolving the company, storing
// the request with de-duplication, triggering the AI contact, and reporting the
// result back via services/estate.submitFollowUp come in the next step.
//
// Env required:
//   ESTATE_WEBHOOK_SECRET — the key Masar issues to Estate; Estate sends it in
//                           the `X-Masar-Webhook-Key` header on every POST.
//
// Mounted at /api/v1/integrations/estate/webhook (see server.js). The global
// express.json() already parses req.body.
const express = require('express');
const crypto = require('crypto');

const router = express.Router();

// A constant-time compare of the webhook key against the configured secret, so
// only Estate (holding the key Masar issued) can post events here. Returns
// false on any mismatch or when the secret is not configured.
function validKey(req) {
  const secret = String(process.env.ESTATE_WEBHOOK_SECRET || '');
  const sent = String(req.get('x-masar-webhook-key') || '');
  if (!secret || !sent) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;              // timingSafeEqual needs equal lengths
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
  if (!b.request_id && b.request_id !== 0) out.push('request_id');
  if (!b.request_status) out.push('request_status');
  if (!b.customer || !b.customer.phone) out.push('customer.phone');
  if (!b.event_id) out.push('event_id');
  return out;
}

// GET /api/v1/integrations/estate/webhook — a reachability check for Estate.
router.get('/', (req, res) => {
  if (!validKey(req)) return res.sendStatus(401);
  return res.status(200).json({ status: true, service: 'estate-webhook', ready: true });
});

// POST /api/v1/integrations/estate/webhook — an attention request to contact.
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
  try {
    // Step 1: just record what arrives so we can see live events during
    // Estate's test. Full handling (resolve the company, store the request with
    // de-duplication on event_id, trigger the AI contact, then report the result
    // via services/estate.submitFollowUp) is added in the next step.
    console.log('[estate-webhook] event', JSON.stringify({
      event_id: body.event_id,
      event: body.event || null,
      request_id: body.request_id,
      request_status: body.request_status,
      project_code: body.project_code || null,
      has_phone: !!(body.customer && body.customer.phone),
      preferred_contact: body.preferred_contact || null,
    }));
  } catch (e) {
    console.error('[estate-webhook] handler error:', e.message);
  }
});

module.exports = { router };
