import { TopBar } from '../components/layout/TopBar';
import { WhatsappBehavior } from '../components/companies/WhatsappBehavior';
import { ConnectWhatsappMeta } from '../components/companies/ConnectWhatsappMeta';

// The company's own view of its WhatsApp assistant: what it says, what it
// knows, and when it answers — and connecting its own number via Meta
// (Coexistence). Superadmin can also connect from the admin WhatsApp page.
export function WhatsappBehaviorPage({ user, pinnedCompanyId }) {
  const companyId = pinnedCompanyId || user?.companyId || null;
  return (
    <div>
      <TopBar title="رد واتساب" subtitle="تعليمات المساعد ومعرفته وساعات رده على واتساب، وربط رقم واتساب." />
      <div className="px-8 py-7 max-w-4xl">
        {companyId
          ? (
            <div className="space-y-6">
              <ConnectWhatsappMeta companyId={companyId} />
              <WhatsappBehavior companyId={companyId} />
            </div>
          )
          : <div className="text-[13px] text-ink-500">لا توجد شركة مرتبطة بحسابك.</div>}
      </div>
    </div>
  );
}
