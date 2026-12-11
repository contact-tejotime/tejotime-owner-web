import { t } from "@/i18n";
import type { MailcrmRead } from "@/lib/server-api";

/**
 * Why a MailCRM page has nothing to show: the backend answered with an error (or, if it predates
 * MailCRM, a 404). Rendered on the server, in place of the page's content.
 */
export default function McUnavailable({ read }: { read: Extract<MailcrmRead<unknown>, { ok: false }> }) {
  return (
    <div className="alert err">
      <b>{t.mailcrm.unavailable.errorTitle}</b>
      <p className="mc-gap-top">{read.message}</p>
    </div>
  );
}
