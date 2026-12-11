import { exec, many, one } from '../../db/pool';
import { logger } from '../../config/logger';
import type { EnvMailbox } from '../../lib/mailcrm-mailbox-config';
import { envMailboxes } from './config';
import { requestGlobalRecalc } from './queue/requests';

/**
 * Mailboxes declared in MAILCRM_MAILBOXES (docs/mailcrm.md §Mailboxes), brought into the database at
 * startup so campaigns, the queue and the Unibox can point at them. Env is the only source:
 *
 *  - a new entry creates its mailbox, with the panel's default limits;
 *  - an entry's `name`, when given, sets the sender name at every restart; limits, warm-up and
 *    pausing are the panel's;
 *  - a mailbox that WAS in env and no longer is becomes `detached` and paused, with its leads paused,
 *    and keeps its history. It can then be deleted from the panel. Putting it back in env re-attaches
 *    it; it stays paused until resumed in the panel.
 *
 * Passwords are never written to the database: credentials.ts reads them from env on every use.
 */

export interface EnvSyncResult {
  created: string[];
  updated: string[];
  detached: string[];
}

async function upsertOne(e: EnvMailbox): Promise<boolean> {
  const existing = await one<{ id: string }>(`select id from mailcrm_mailbox where lower(email) = $1`, [e.email]);
  if (!existing) {
    await exec(`insert into mailcrm_mailbox (email, display_name) values ($1, $2)`, [e.email, e.name ?? e.email.split('@')[0]]);
    return true;
  }
  await exec(
    `update mailcrm_mailbox set detached = false, display_name = coalesce($2, display_name), updated_at = now() where id = $1`,
    [existing.id, e.name ?? null],
  );
  return false;
}

export async function syncEnvMailboxes(list: EnvMailbox[] = envMailboxes()): Promise<EnvSyncResult> {
  const result: EnvSyncResult = { created: [], updated: [], detached: [] };
  for (const e of list) {
    (await upsertOne(e) ? result.created : result.updated).push(e.email);
  }

  const emails = list.map((e) => e.email);
  const gone = await many<{ id: string; email: string }>(
    `update mailcrm_mailbox
        set detached = true, paused = true, ramp_up_paused_at = coalesce(ramp_up_paused_at, now()), updated_at = now()
      where not detached and not (lower(email) = any($1::text[]))
      returning id, email`,
    [emails],
  );
  for (const g of gone) {
    await exec(
      `update mailcrm_campaign_lead set sending_paused = true, paused_by_mailbox_id = $1, updated_at = now()
        where id in (select distinct campaign_lead_id from mailcrm_queue_slot where mailbox_id = $1) and not sending_paused`,
      [g.id],
    );
    await exec(`delete from mailcrm_queue_slot where mailbox_id = $1`, [g.id]);
    result.detached.push(g.email);
  }
  if (result.created.length || result.detached.length) await requestGlobalRecalc('env_mailboxes_changed');
  if (result.created.length || result.updated.length || result.detached.length) {
    logger.info({ created: result.created.length, updated: result.updated.length, detached: result.detached.length }, 'MailCRM env mailboxes synced');
  }
  return result;
}
