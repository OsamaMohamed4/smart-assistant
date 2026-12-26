import { useEffect, useState, useCallback } from 'react';
import { PhoneCall, RefreshCw } from 'lucide-react';
import { TopBar } from '../components/layout/TopBar';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { EmptyState } from '../components/ui/EmptyState';
import { useToast } from '../components/ui/Toast';
import { api } from '../lib/api';
import { relTime } from '../lib/utils';

// Estate → Masar callbacks: the leads Estate sent that the agent dials back.
// The list is built from the contacts of the campaigns the Estate webhook
// created (services/../estate-webhook.js), newest first.
const STATUS_META = {
  scheduled: { label: 'مجدولة', tone: 'neutral' },
  pending  : { label: 'بالانتظار', tone: 'neutral' },
  calling  : { label: 'جارٍ الاتصال', tone: 'warning' },
  completed: { label: 'تمت', tone: 'success' },
  no_answer: { label: 'لم يرد', tone: 'info' },
  failed   : { label: 'فشلت', tone: 'danger' },
  cancelled: { label: 'ملغاة', tone: 'neutral' },
};

const fmtTime = (s) => { try { return relTime(s); } catch { return s || '—'; } };

// A pending contact whose not_before is still in the future is waiting for its
// scheduled callback time (the delay), not stuck.
function effectiveStatus(r) {
  if (r.status === 'pending' && r.notBefore && new Date(r.notBefore).getTime() > Date.now()) return 'scheduled';
  return r.status;
}

export function EstateCallsPage({ pinnedCompanyId }) {
  const { push } = useToast();
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState(pinnedCompanyId || null);
  const [calls, setCalls] = useState(null);

  useEffect(() => {
    if (pinnedCompanyId) { setCompanyId(pinnedCompanyId); return; }
    api.listCompanies().then((cs) => {
      setCompanies(cs || []);
      setCompanyId((curr) => curr || cs?.[0]?.id || null);
    }).catch((e) => push(e.message, 'error'));
  }, [pinnedCompanyId]);

  const load = useCallback(() => {
    if (!companyId) return;
    api.estateCalls(companyId).then((r) => setCalls(r.calls || [])).catch((e) => push(e.message, 'error'));
  }, [companyId, push]);

  useEffect(() => { setCalls(null); load(); }, [load]);

  // Live refresh while anything is scheduled or dialling.
  useEffect(() => {
    if (!calls?.some((r) => ['scheduled', 'calling', 'pending'].includes(effectiveStatus(r)))) return;
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [calls, load]);

  return (
    <div>
      <TopBar
        title="مكالمات Estate"
        subtitle="العملاء الذين أرسلهم Estate، ويتصل بهم الوكيل تلقائياً بعد مدة التأخير."
        right={<>
          {!pinnedCompanyId && companies.length > 1 && (
            <select value={companyId || ''} onChange={(e) => setCompanyId(e.target.value)}
              className="h-9 px-3 pr-9 bg-white border border-ink-200 rounded-xl text-[13px] focus-ring">
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          <Button variant="secondary" size="md" onClick={load} className="gap-1.5">
            <RefreshCw className="w-3.5 h-3.5" /> تحديث
          </Button>
        </>}
      />

      <div className="px-8 py-7 max-w-5xl">
        {calls && calls.length === 0 && (
          <EmptyState icon={PhoneCall} title="لا توجد مكالمات Estate بعد"
            description="حين يرسل Estate عميلاً مهتمّاً ويكون الاتصال التلقائي مفعّلاً، يظهر هنا مع حالة الاتصال ونتيجته." />
        )}
        {calls && calls.length > 0 && (
          <div className="bg-white border border-ink-100 rounded-2xl shadow-card overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="bg-ink-50/60 text-ink-500 text-[12px]">
                  <th className="px-4 py-3 text-right font-semibold">العميل</th>
                  <th className="px-4 py-3 text-right font-semibold">رقم طلب Estate</th>
                  <th className="px-4 py-3 text-right font-semibold">الحالة</th>
                  <th className="px-4 py-3 text-right font-semibold">موعد الاتصال</th>
                  <th className="px-4 py-3 text-right font-semibold">المحاولات</th>
                  <th className="px-4 py-3 text-right font-semibold">التاريخ</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((r) => {
                  const st = effectiveStatus(r);
                  const meta = STATUS_META[st] || STATUS_META.pending;
                  return (
                    <tr key={r.id} className="border-t border-ink-100 align-top">
                      <td className="px-4 py-3">
                        <div className="font-medium text-ink-900">{r.name || 'بدون اسم'}</div>
                        <div className="text-[12px] text-ink-500 font-mono" dir="ltr">{r.phone || '—'}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-ink-700" dir="ltr">{r.requestId || '—'}</td>
                      <td className="px-4 py-3">
                        <Badge tone={meta.tone} dot>{meta.label}</Badge>
                        {st === 'failed' && r.lastError && (
                          <div className="mt-1 text-[11px] text-rose-700 max-w-[240px] whitespace-normal">{r.lastError}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-ink-600">{st === 'scheduled' && r.notBefore ? fmtTime(r.notBefore) : '—'}</td>
                      <td className="px-4 py-3 text-ink-600">{r.attempts ?? 0}</td>
                      <td className="px-4 py-3 text-ink-500">{fmtTime(r.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
