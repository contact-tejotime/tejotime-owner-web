import type { WhatsAppMessageStatus } from "@/lib/types";
import { t } from "@/i18n";

/** WhatsApp's own ticks: ✓ sent, ✓✓ delivered, blue ✓✓ read (and replied). */
const TICKS: Partial<Record<WhatsAppMessageStatus, string>> = {
  sent: "✓",
  delivered: "✓✓",
  read: "✓✓",
  replied: "✓✓",
};

export default function WhatsAppStatus({ status }: { status: WhatsAppMessageStatus | null }) {
  if (!status) return <span className="wa-muted">{t.common.dash}</span>;
  const ticks = TICKS[status];
  return (
    <span className={`wa-status ${status}`}>
      {ticks && (
        <span className="ticks" aria-hidden="true">
          {ticks}
        </span>
      )}
      {t.whatsapp.status[status] ?? status}
    </span>
  );
}
