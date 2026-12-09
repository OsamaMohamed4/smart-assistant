// Meta (WhatsApp Cloud API) — Graph API calls for Coexistence onboarding.
//
// Exchanges the Embedded Signup `code` for a business access token and
// subscribes THIS app to the client's WABA so its webhook events reach our
// /webhook/meta endpoint. It deliberately NEVER calls
// /<phone_number_id>/register: with Coexistence the number stays registered on
// the client's WhatsApp Business app, and calling register would take it over
// and break that.
//
// Env required:
//   META_APP_ID, META_APP_SECRET  — this platform's Meta app
//   META_GRAPH_VERSION            — e.g. v27.0 (defaults to v27.0)
const axios = require('axios');

const GRAPH = 'https://graph.facebook.com';
const VERSION = () => String(process.env.META_GRAPH_VERSION || 'v27.0').replace(/^\/+|\/+$/g, '');
const base = () => `${GRAPH}/${VERSION()}`;
const TIMEOUT_MS = 15000;

const appId = () => String(process.env.META_APP_ID || '').trim();
const appSecret = () => String(process.env.META_APP_SECRET || '').trim();

function errText(e) {
  const d = e?.response?.data?.error;
  if (d?.message) return String(d.message).slice(0, 300);
  if (e?.response?.status) return `HTTP ${e.response.status}`;
  return String(e?.message || e).slice(0, 300);
}

// Exchange the Embedded Signup authorization code for an access token.
async function exchangeCode(code) {
  if (!appId() || !appSecret()) throw new Error('META_APP_ID / META_APP_SECRET غير مضبوطين على الخادم');
  if (!code) throw new Error('code مفقود');
  let r;
  try {
    r = await axios.get(`${base()}/oauth/access_token`, {
      timeout: TIMEOUT_MS,
      params: { client_id: appId(), client_secret: appSecret(), code },
    });
  } catch (e) {
    throw new Error(`فشل تبديل الـcode: ${errText(e)}`);
  }
  const token = r.data?.access_token;
  if (!token) throw new Error('ميتا لم تُرجِع access_token');
  return token;
}

// Subscribe THIS app to the client's WABA so its events reach our webhook.
// Coexistence: do NOT call /register on the phone number.
async function subscribeApp(wabaId, accessToken) {
  if (!wabaId) throw new Error('waba_id مفقود');
  if (!accessToken) throw new Error('access token مفقود');
  let r;
  try {
    r = await axios.post(`${base()}/${encodeURIComponent(wabaId)}/subscribed_apps`, null, {
      timeout: TIMEOUT_MS,
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch (e) {
    throw new Error(`فشل الاشتراك في subscribed_apps: ${errText(e)}`);
  }
  if (r.data && r.data.success === false) throw new Error('ميتا رفضت الاشتراك (success=false)');
  return true;
}

// The WABA's phone numbers. Coexistence often does NOT return phone_number_id
// in the Embedded Signup session (the number is shared asynchronously), so the
// backend resolves it here from the WABA using the exchanged token, instead of
// relying on the browser to provide it.
async function listPhoneNumbers(wabaId, accessToken) {
  if (!wabaId) throw new Error('waba_id مفقود');
  if (!accessToken) throw new Error('access token مفقود');
  let r;
  try {
    r = await axios.get(`${base()}/${encodeURIComponent(wabaId)}/phone_numbers`, {
      timeout: TIMEOUT_MS,
      headers: { Authorization: `Bearer ${accessToken}` },
      params: { fields: 'id,display_phone_number,verified_name,code_verification_status' },
    });
  } catch (e) {
    throw new Error(`فشل جلب أرقام الواتساب من الـWABA: ${errText(e)}`);
  }
  return Array.isArray(r.data?.data) ? r.data.data : [];
}

module.exports = { exchangeCode, subscribeApp, listPhoneNumbers, errText, VERSION };
