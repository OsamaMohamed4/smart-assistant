import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { Label } from '../ui/Input';
import { useToast } from '../ui/Toast';
import { api } from '../../lib/api';

// Connect a company's WhatsApp number to the platform via Meta Embedded Signup
// v4 with Coexistence: the client links their number WITHOUT removing it from
// the WhatsApp Business app. The browser gets back a short-lived `code` plus the
// WABA id (and, when Meta provides it, the phone-number id) and hands them to
// the backend (POST /api/companies/:id/whatsapp/connect), which exchanges the
// code for a token, subscribes our app to the WABA, and — when the phone-number
// id was not provided — resolves it from the WABA. No /register is ever called.
//
// Coexistence note: the Embedded Signup session often does NOT return
// phone_number_id (the number is shared asynchronously), so we require only the
// code + waba_id here and let the backend fetch the phone number.
//
// These three are the platform's OWN Meta app public identifiers (not secrets):
// the same app onboards every client, which is what makes this multi-tenant.
const FB_APP_ID = '2193410268217578';
const FB_CONFIG_ID = '1854784125556607';
const FB_GRAPH_VERSION = 'v27.0';

let sdkPromise = null;
function loadFbSdk() {
  if (window.FB) return Promise.resolve(window.FB);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve) => {
    window.fbAsyncInit = function () {
      window.FB.init({ appId: FB_APP_ID, autoLogAppEvents: true, xfbml: false, version: FB_GRAPH_VERSION });
      resolve(window.FB);
    };
    const id = 'facebook-jssdk';
    if (!document.getElementById(id)) {
      const js = document.createElement('script');
      js.id = id;
      js.async = true;
      js.defer = true;
      js.crossOrigin = 'anonymous';
      js.src = 'https://connect.facebook.net/en_US/sdk.js';
      document.body.appendChild(js);
    }
  });
  return sdkPromise;
}

export function ConnectWhatsappMeta({ companyId, onConnected }) {
  const { push } = useToast();
  const [busy, setBusy] = useState(false);
  // Session Logging fills these during the Embedded Signup popup; the FB.login
  // callback reads them when it returns the code.
  const sessionRef = useRef({ waba_id: '', phone_number_id: '' });

  useEffect(() => { loadFbSdk(); }, []);

  useEffect(() => {
    const onMessage = (event) => {
      let host;
      try { host = new URL(event.origin).hostname; } catch { return; }
      if (host !== 'facebook.com' && host !== 'www.facebook.com' && !host.endsWith('.facebook.com')) return;
      let data;
      try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch { return; }
      if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
      // Accept any FINISH* event (FINISH, FINISH_ONLY_WABA,
      // FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING…) and capture whatever is
      // present without wiping what a previous event already set.
      if (typeof data.event === 'string' && data.event.startsWith('FINISH') && data.data) {
        sessionRef.current = {
          waba_id: data.data.waba_id || data.data.whatsapp_business_account_id || sessionRef.current.waba_id || '',
          phone_number_id: data.data.phone_number_id || sessionRef.current.phone_number_id || '',
        };
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const connect = async () => {
    const FB = await loadFbSdk();
    if (!FB) { push('تعذّر تحميل أداة ميتا، حدّث الصفحة وحاول من جديد', 'error'); return; }
    sessionRef.current = { waba_id: '', phone_number_id: '' };
    FB.login((response) => {
      const code = response?.authResponse?.code;
      if (!code) { push('أُلغي الربط أو لم يكتمل', 'error'); return; }
      const { waba_id, phone_number_id } = sessionRef.current;
      // phone_number_id is optional in Coexistence — the backend resolves it
      // from the WABA when it is missing. Only the WABA id is required here.
      if (!waba_id) {
        push('لم يصل معرّف حساب واتساب (waba_id) من ميتا. أعد المحاولة.', 'error');
        return;
      }
      setBusy(true);
      api.connectWhatsappMeta(companyId, { code, waba_id, phone_number_id })
        .then((r) => { push('تم ربط رقم واتساب بنجاح', 'success'); onConnected?.(r); })
        .catch((e) => push(e.message, 'error'))
        .finally(() => setBusy(false));
    }, {
      config_id: FB_CONFIG_ID,
      response_type: 'code',
      override_default_response_type: true,
      extras: {
        setup: {},
        featureType: 'whatsapp_business_app_onboarding',
        sessionInfoVersion: '3',
        version: 'v4',
      },
    });
  };

  return (
    <div className="rounded-xl border border-ink-100 px-4 py-3 space-y-2">
      <Label>ربط واتساب عبر ميتا (Coexistence)</Label>
      <p className="text-[11.5px] text-ink-500 leading-relaxed">
        يربط رقم واتساب بزنس الخاص بالشركة بالمنصة مباشرة عبر ميتا، دون حذف الحساب من تطبيق واتساب بزنس.
        اضغط الزر وأكمل خطوات ميتا (تسجيل الدخول واختيار الرقم).
      </p>
      <Button variant="brand" loading={busy} onClick={connect}>ربط رقم واتساب</Button>
    </div>
  );
}
