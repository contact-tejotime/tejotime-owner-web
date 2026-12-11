import { notFound } from "next/navigation";
import McTabs from "@/components/mailcrm/McTabs";
import { McToastProvider } from "@/components/mailcrm/McToast";
import McHelpMenu from "@/components/mailcrm/McHelpMenu";
import McTestModeBanner from "@/components/mailcrm/McTestModeBanner";
import McTour from "@/components/mailcrm/McTour";
import { getMe } from "@/lib/server-api";
import { t } from "@/i18n";

export const dynamic = "force-dynamic";

/**
 * MailCRM (docs/mailcrm.md): cold email from the owner's own mailboxes. Owner-only.
 *
 * An employee is answered 403 by src/proxy.ts before this runs. The notFound() below is the
 * backstop for when the proxy could not ask the backend. Neither guards the data: the backend
 * 403s every /admin/mailcrm endpoint for anyone but the owner.
 *
 * Around every section: the Help menu (tour, deliverability tips, about), the test-mode banner, and
 * the tour, which opens by itself the first time MailCRM is used in a browser.
 */
export default async function MailcrmLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const me = await getMe();
  if (me?.role !== "owner") notFound();

  return (
    <McToastProvider>
      <div className="wrap wide mc">
        <div className="page-head mc-page-head">
          <div>
            <h1>{t.mailcrm.title}</h1>
            <p>{t.mailcrm.subtitle}</p>
          </div>
          <McHelpMenu />
        </div>
        <McTestModeBanner />
        <McTabs />
        {children}
      </div>
      <McTour />
    </McToastProvider>
  );
}
