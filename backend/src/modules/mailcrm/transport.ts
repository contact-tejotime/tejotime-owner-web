import { env } from '../../config/env';
import { exec, one } from '../../db/pool';
import { composeMessage, type ComposeInput } from '../../integrations/mail/mime';
import { sanitizeConnectionError, smtpSend, SMTP_FAILURE_NOTIFY_THRESHOLD } from '../../integrations/mail/smtp';
import { MailSendError, isMailSendError, type SendResult } from '../../integrations/mail/types';
import { smtpPolicy } from './config';
import { setAuthCooldown, smtpCredentials, type MailboxIdentity } from './credentials';

/**
 * One send through a mailbox, over Zoho's SMTP (docs/mailcrm.md §Sending). Campaign sends, Unibox
 * replies, test sends and notification e-mails all come through here, so MAILCRM_TEST_TO and the
 * mailbox's send health apply to every one of them.
 */

export interface SendRequest extends Omit<ComposeInput, 'from' | 'fromName'> {
  fromName?: string;
}

export interface SendOutcome extends SendResult {
  /** What the relay answered, for the send-test report. */
  relayResponse?: string;
}

/** Record a failure on the mailbox; returns the consecutive-failure streak. */
export async function recordSendFailure(mailboxId: string, message: string): Promise<number> {
  const safe = (sanitizeConnectionError(message) || message).slice(0, 2000);
  const row = await one<{ consecutive_failures: number }>(
    `insert into mailcrm_mailbox_health (mailbox_id, last_send_error, last_send_error_at, consecutive_failures, updated_at)
     values ($1, $2, now(), 1, now())
     on conflict (mailbox_id) do update
       set last_send_error = excluded.last_send_error, last_send_error_at = now(),
           consecutive_failures = mailcrm_mailbox_health.consecutive_failures + 1, updated_at = now()
     returning consecutive_failures`,
    [mailboxId, safe],
  );
  return row?.consecutive_failures ?? 1;
}

export async function recordSendSuccess(mailboxId: string): Promise<void> {
  await exec(
    `insert into mailcrm_mailbox_health (mailbox_id, last_send_at, consecutive_failures, updated_at)
     values ($1, now(), 0, now())
     on conflict (mailbox_id) do update
       set last_send_at = now(), last_send_error = null, consecutive_failures = 0, updated_at = now()`,
    [mailboxId],
  );
}

export { SMTP_FAILURE_NOTIFY_THRESHOLD };

export async function sendFromMailbox(
  mailbox: MailboxIdentity & { display_name?: string },
  req: SendRequest,
  opts: { recordHealth?: boolean } = {},
): Promise<SendOutcome> {
  const originalTo = req.to;
  const to = env.MAILCRM_TEST_TO || req.to;
  const headers = { ...(req.headers ?? {}) };
  if (env.MAILCRM_TEST_TO && originalTo !== to) headers['X-MailCRM-Original-To'] = originalTo;
  const fromName = req.fromName ?? mailbox.display_name ?? '';
  const composed = await composeMessage({ ...req, to, headers, from: mailbox.email, fromName });
  try {
    const creds = smtpCredentials(mailbox);
    if (!creds) throw new MailSendError('auth', 'This mailbox is not in MAILCRM_MAILBOXES any more, so it has no password to send with');
    const r = await smtpSend(
      { from: mailbox.email, fromName, to, subject: req.subject, raw: composed.raw, messageId: composed.messageId },
      creds,
      smtpPolicy(),
    );
    // SMTP has no provider thread: the thread key is the first References id, else our own id.
    const firstRef = (req.references ?? [])[0];
    const out: SendOutcome = { messageId: r.messageId, threadId: firstRef || composed.messageId, relayResponse: r.response };
    if (opts.recordHealth !== false) await recordSendSuccess(mailbox.id);
    return out;
  } catch (err) {
    const e = isMailSendError(err) ? err : new MailSendError('transient', (err as Error)?.message ?? 'Send failed');
    if (e.kind === 'auth' || e.kind === 'permission') setAuthCooldown(mailbox.id);
    if (opts.recordHealth !== false) await recordSendFailure(mailbox.id, e.message);
    throw e;
  }
}
