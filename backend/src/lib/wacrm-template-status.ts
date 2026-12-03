/**
 * Meta's template statuses as WACRM's template manager stores them (docs/wacrm.md). Ported from
 * the CRM's lib/whatsapp/template-status-normalize.ts (MIT). Pure: no imports.
 */
export type TemplateStatus =
  | 'DRAFT'
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAUSED'
  | 'DISABLED'
  | 'IN_APPEAL'
  | 'PENDING_DELETION';

const ALLOWED: readonly TemplateStatus[] = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'IN_APPEAL',
  'PENDING_DELETION',
];

/** A status from Meta's template list. Anything unknown is treated as still in review. */
export function normalizeTemplateStatus(raw: string | null | undefined): TemplateStatus {
  const upper = (raw ?? '').toUpperCase();
  if (upper === 'PENDING_REVIEW') return 'PENDING';
  return (ALLOWED as readonly string[]).includes(upper) ? (upper as TemplateStatus) : 'PENDING';
}

/** Webhook events that are not statuses by name but mean one. */
const WEBHOOK_EVENT_STATUS: Readonly<Record<string, TemplateStatus>> = {
  REINSTATED: 'APPROVED',
  DELETED: 'PENDING_DELETION',
};

/** The status a `message_template_status_update` event means, or null for an event that is not one. */
export function templateStatusFromWebhookEvent(event: string | null | undefined): TemplateStatus | null {
  const upper = (event ?? '').toUpperCase();
  if (upper === 'PENDING_REVIEW') return 'PENDING';
  if ((ALLOWED as readonly string[]).includes(upper)) return upper as TemplateStatus;
  return WEBHOOK_EVENT_STATUS[upper] ?? null;
}

/** An approval or a resubmission clears the last rejection's reason. */
export function clearsRejectionReason(status: TemplateStatus): boolean {
  return status === 'APPROVED' || status === 'PENDING';
}

/** Meta's quality score, or null for anything else (UNKNOWN, missing). */
export function normalizeQualityScore(raw: string | null | undefined): 'GREEN' | 'YELLOW' | 'RED' | null {
  const upper = (raw ?? '').toUpperCase();
  return upper === 'GREEN' || upper === 'YELLOW' || upper === 'RED' ? upper : null;
}
