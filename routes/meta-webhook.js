// Meta (WhatsApp Cloud API) webhook — Coexistence / Embedded Signup.
//
// This is the single platform webhook that Meta calls for every connected
// company. Step 1 of the integration: verify the endpoint (GET) and accept
// events (POST) with a valid signature, returning 200 fast so Meta does not
// retry. Routing each event to the right tenant (by phone_number_id) and the
// send/receive + templates logic come in the next steps.
//
// Env required:
//   META_VERIFY_TOKEN  — the token Meta echoes back on verification (GET)
//   META_APP_SECRET    — used to verify X-Hub-Signature-256 on every POST
//
// Mounted at /webhook/meta (see server.js). The global express.json({ verify })
// already captures the raw body as req.rawBody, which the signature check needs.
const express = require('express');
const crypto = require('crypto');

const router = express.Router();

// Meta signs every POST with HMAC-SHA256 of the raw body, keyed by the App
// Secret, in the header `X-Hub-Signature-256: sha256=<hex>`. Reject anything
// that does not match, so only Meta can post events here.
function validSignature(req) {
  const secret = String(process.env.META_APP_SECRET || '');
  const header = String(req.get('x-hub-signature-256') || '');
  if (!secret || !header || !req.rawBody) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  } catch {
    return false; // different lengths → not a match
  }
}

// GET /webhook/meta — Meta's one-time verification handshake.
router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token && token === process.env.META_VERIFY_TOKEN) {
    return res.status(200).send(String(challenge ?? ''));
  }
  return res.sendStatus(403);
});

// POST /webhook/meta — incoming events (messages, echoes, state sync, history,
// account updates, template status). Acknowledge within a couple of seconds.
router.post('/', (req, res) => {
  if (!validSignature(req)) {
    console.warn('[meta-webhook] rejected: invalid or missing signature');
    return res.sendStatus(403);
  }
  // Acknowledge first so Meta never retries, then process out of band.
  res.sendStatus(200);
  try {
    const body = req.body || {};
    // Step 1: just record what arrives so we can see live events during
    // Meta's test. Full handling is added in the next steps.
    for (const entry of body.entry || []) {
      const wabaId = entry.id;
      for (const change of entry.changes || []) {
        const field = change.field; // messages | smb_message_echoes | smb_app_state_sync | history | account_update | message_template_status_update
        const phoneNumberId = change.value?.metadata?.phone_number_id || null;
        console.log('[meta-webhook] event', JSON.stringify({ wabaId, field, phoneNumberId }));
      }
    }
    // Fallback log for payloads that don't fit the entry/changes shape.
    if (!body.entry) {
      console.log('[meta-webhook] event (raw)', JSON.stringify(body).slice(0, 1000));
    }
  } catch (e) {
    console.error('[meta-webhook] handler error:', e.message);
  }
});

module.exports = { router };
