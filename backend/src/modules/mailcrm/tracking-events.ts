import type { PoolClient } from 'pg';
import { logger } from '../../config/logger';
import { one, transaction } from '../../db/pool';
import { emitMailcrmEvent } from './events';
import { mailScanner } from './mail-scanners';
import { mailcrmNow } from './time';

/**
 * Opens, clicks and unsubscribes (docs/mailcrm.md §Tracking), Quickly's tracking_events.py:
 *  - The owner's own IPs (Settings → Known IPs: permanent, or not yet expired) are not counted.
 *  - Neither are two mail scanners, which act with no person behind them (owner, 2026-12-11;
 *    mail-scanners.ts). Google's loads the pixel as an email reaches Gmail. Zoho follows the links in
 *    every reply that lands in the mailbox. Quickly counted them, and each became an "Email opened" or
 *    "Link clicked" that nobody caused. They still get the GIF or the redirect, and the skip is logged.
 *    Other scanners and Apple Mail Privacy Protection's opens are still counted.
 *  - Mail clients, proxies and link scanners retry: the same email and IP within 5 seconds is one
 *    event. The check holds the email's row lock, so two retries at once can't both pass it.
 *  - A click does not mark the email opened (no image was loaded).
 * Unsubscribing ends the lead's enrollment in that campaign only.
 * Events are stamped with MailCRM's clock (mailcrmNow), like the sends they belong to, so Analytics
 * puts an email and its opens on the same days when the development time offset is set.
 */

const DEDUPE_SECONDS = 5;

async function isKnownIp(db: PoolClient, ip: string | null): Promise<boolean> {
  if (!ip) return false;
  const r = await db.query(
    `select 1 from mailcrm_known_ip where ip_address = $1 and (permanent or expires_at > now()) limit 1`,
    [ip],
  );
  return (r.rowCount ?? 0) > 0;
}

async function isRepeat(
  db: PoolClient,
  table: 'mailcrm_email_open' | 'mailcrm_email_click',
  column: 'opened_at' | 'clicked_at',
  logId: string,
  ip: string | null,
  at: Date,
) {
  if (!ip) return false;
  await db.query('select id from mailcrm_email_log where id = $1 for update', [logId]);
  const r = await db.query(
    `select 1 from ${table} where email_log_id = $1 and ip_address = $2 and ${column} >= $4::timestamptz - make_interval(secs => $3) limit 1`,
    [logId, ip, DEDUPE_SECONDS, at],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function recordOpen(token: string, ip: string | null, userAgent: string | null): Promise<boolean> {
  const log = await one<{ id: string; lead_id: string; campaign_id: string }>(
    'select id, lead_id, campaign_id from mailcrm_email_log where open_token = $1',
    [token],
  );
  if (!log) return false;
  const scanner = mailScanner('open', ip, userAgent);
  if (scanner) {
    logger.info({ scanner, emailLogId: log.id, ip }, 'MailCRM: a mail scanner loaded the open pixel; not counted as an open');
    return false;
  }
  const at = await mailcrmNow();
  const recorded = await transaction(async (db) => {
    if (await isKnownIp(db, ip)) return false;
    if (await isRepeat(db, 'mailcrm_email_open', 'opened_at', log.id, ip, at)) return false;
    await db.query('insert into mailcrm_email_open (email_log_id, ip_address, user_agent, opened_at) values ($1, $2, $3, $4)', [
      log.id,
      ip,
      userAgent,
      at,
    ]);
    await db.query('update mailcrm_email_log set opened = true where id = $1 and not opened', [log.id]);
    return true;
  });
  if (recorded) {
    await emitMailcrmEvent('email.opened', { email_log_id: log.id, lead_id: log.lead_id, campaign_id: log.campaign_id, ip_address: ip });
  }
  return recorded;
}

/** The link's destination, or null for an unknown token (a 404). The click is recorded only for a known link. */
export async function recordClick(token: string, ip: string | null, userAgent: string | null): Promise<string | null> {
  const link = await one<{ email_log_id: string; original_url: string; lead_id: string; campaign_id: string }>(
    `select t.email_log_id, t.original_url, e.lead_id, e.campaign_id
       from mailcrm_tracked_link t join mailcrm_email_log e on e.id = t.email_log_id where t.token = $1`,
    [token],
  );
  if (!link) return null;
  // A scanner or a known IP is still sent on to the page; it just isn't counted.
  const scanner = mailScanner('click', ip, userAgent);
  if (scanner) {
    logger.info({ scanner, emailLogId: link.email_log_id, ip }, 'MailCRM: a mail scanner followed a tracked link; not counted as a click');
    return link.original_url;
  }
  const at = await mailcrmNow();
  const recorded = await transaction(async (db) => {
    if (await isKnownIp(db, ip)) return false;
    if (await isRepeat(db, 'mailcrm_email_click', 'clicked_at', link.email_log_id, ip, at)) return false;
    await db.query(
      'insert into mailcrm_email_click (email_log_id, link_token, original_url, ip_address, user_agent, clicked_at) values ($1, $2, $3, $4, $5, $6)',
      [link.email_log_id, token, link.original_url, ip, userAgent, at],
    );
    await db.query('update mailcrm_email_log set clicked = true where id = $1 and not clicked', [link.email_log_id]);
    return true;
  });
  if (recorded) {
    await emitMailcrmEvent('email.clicked', {
      email_log_id: link.email_log_id,
      lead_id: link.lead_id,
      campaign_id: link.campaign_id,
      original_url: link.original_url,
      ip_address: ip,
    });
  }
  return link.original_url;
}

export type UnsubscribeOutcome = 'unsubscribed' | 'already' | 'invalid';

/**
 * Quickly's process_unsubscribe: the enrollment becomes unsubscribed, its interest is cleared and its
 * planned sends go. Fix: the event reports the status the enrollment really had (Quickly always said
 * "active").
 */
export async function unsubscribe(token: string): Promise<UnsubscribeOutcome> {
  const row = await one<{ lead_id: string; campaign_id: string; email: string }>(
    `select t.lead_id, t.campaign_id, l.email from mailcrm_unsub_token t join mailcrm_lead l on l.id = t.lead_id where t.token = $1`,
    [token],
  );
  if (!row) return 'invalid';
  const before = await transaction(async (db) => {
    const cl = (
      await db.query<{ id: string; enrollment_status: string }>(
        'select id, enrollment_status from mailcrm_campaign_lead where lead_id = $1 and campaign_id = $2 for update',
        [row.lead_id, row.campaign_id],
      )
    ).rows[0];
    if (!cl) return null;
    await db.query('delete from mailcrm_queue_slot where campaign_lead_id = $1', [cl.id]);
    if (cl.enrollment_status === 'unsubscribed') return null;
    await db.query(
      `update mailcrm_campaign_lead set enrollment_status = 'unsubscribed', interest_status = null, updated_at = now() where id = $1`,
      [cl.id],
    );
    return cl.enrollment_status;
  });
  if (before === null) return 'already';
  const base = { lead_id: row.lead_id, lead_email: row.email, campaign_id: row.campaign_id };
  await emitMailcrmEvent('lead.unsubscribed', base);
  await emitMailcrmEvent('lead.status_changed', { ...base, old_enrollment_status: before, new_enrollment_status: 'unsubscribed' });
  return 'unsubscribed';
}
