import { logger } from '../../config/logger';

/**
 * MailCRM's events (docs/mailcrm.md §Events): what happened, said once, after the change is committed.
 * Webhooks and notifications subscribe here (each turns an event into durable jobs), so the code that
 * sends, tracks or syncs never needs to know who listens. Quickly fired some events inside the
 * transaction they describe, so a rollback could still deliver them; here the caller emits only after
 * its commit.
 */

export const MAILCRM_EVENTS = [
  'email.sent',
  'email.opened',
  'email.clicked',
  'email.bounced',
  'lead.replied',
  'lead.interested',
  'lead.not_interested',
  'lead.out_of_office',
  'lead.auto_reply',
  'lead.wrong_person',
  'lead.unsubscribed',
  'lead.status_changed',
  'lead.verification_changed',
  'daily_limit',
  'rate_limit',
  'token_expired',
  'inbox.send_failing',
  'feature.error',
] as const;
export type MailcrmEvent = (typeof MAILCRM_EVENTS)[number];

type Listener = (event: MailcrmEvent, data: Record<string, unknown>) => void | Promise<void>;
const listeners: Listener[] = [];

export function onMailcrmEvent(listener: Listener): void {
  listeners.push(listener);
}

/** Never throws: a listener that fails is logged, and the event still reaches the others. */
export async function emitMailcrmEvent(event: MailcrmEvent, data: Record<string, unknown>): Promise<void> {
  const payload = { ...data, timestamp: (data.timestamp as string | undefined) ?? new Date().toISOString() };
  for (const l of listeners) {
    try {
      await l(event, payload);
    } catch (err) {
      logger.warn({ err, event }, 'MailCRM event listener failed');
    }
  }
}
