import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { pool } from '../../db/pool';
import { enqueueJob, registerJob } from './jobs';
import { onMailcrmLifecycle } from './lifecycle';
import { addDays, dateInZone, mailcrmNow, zonedTimeToUtc } from './time';

/**
 * Quickly's bounded retention sweep (app/retention.py): the high-volume event tables keep a window,
 * not everything forever. Opens and clicks go after a year, notifications after 90 days. Deletes run
 * in batches, each its own statement, so a big table never holds one long transaction. A window of
 * 0 days turns that sweep off.
 *
 * It runs as the `retention_sweep` job (one attempt) at 03:15 each night in DEFAULT_TIMEZONE, as
 * Quickly's cron did, so a restart in the middle simply runs it again the next night.
 */

export const TRACKING_RETENTION_DAYS = 365;
export const NOTIFICATION_RETENTION_DAYS = 90;
export const RETENTION_BATCH = 5000;
const SWEEP_AT_MINUTES = 3 * 60 + 15;
const DAY_MS = 86_400_000;

export interface RetentionResult {
  opens: number;
  clicks: number;
  notifications: number;
}

const TABLES = {
  opens: { table: 'mailcrm_email_open', column: 'opened_at' },
  clicks: { table: 'mailcrm_email_click', column: 'clicked_at' },
  notifications: { table: 'mailcrm_notification', column: 'created_at' },
} as const;

async function deleteOlderThan(which: keyof typeof TABLES, cutoff: Date, batch: number): Promise<number> {
  const { table, column } = TABLES[which];
  let total = 0;
  for (;;) {
    const r = await pool.query(`delete from ${table} where id in (select id from ${table} where ${column} < $1 limit $2)`, [cutoff, batch]);
    const n = r.rowCount ?? 0;
    total += n;
    if (n < batch) return total;
  }
}

/** One sweep. `now` defaults to MailCRM's clock, which carries the dev time offset like the stamps it compares with. */
export async function runRetentionSweep(
  opts: { now?: Date; trackingDays?: number; notificationDays?: number; batch?: number } = {},
): Promise<RetentionResult> {
  const now = opts.now ?? (await mailcrmNow());
  const trackingDays = opts.trackingDays ?? TRACKING_RETENTION_DAYS;
  const notificationDays = opts.notificationDays ?? NOTIFICATION_RETENTION_DAYS;
  const batch = Math.max(1, opts.batch ?? RETENTION_BATCH);
  const result: RetentionResult = { opens: 0, clicks: 0, notifications: 0 };
  if (trackingDays > 0) {
    const cutoff = new Date(now.getTime() - trackingDays * DAY_MS);
    result.opens = await deleteOlderThan('opens', cutoff, batch);
    result.clicks = await deleteOlderThan('clicks', cutoff, batch);
  }
  if (notificationDays > 0) {
    result.notifications = await deleteOlderThan('notifications', new Date(now.getTime() - notificationDays * DAY_MS), batch);
  }
  logger.info(result, 'MailCRM retention sweep');
  return result;
}

registerJob('retention_sweep', async () => {
  await runRetentionSweep();
});

/** Milliseconds from `from` to the next 03:15 on the owner's clock. */
export function msUntilNextSweep(from: Date = new Date(), timeZone: string = env.DEFAULT_TIMEZONE): number {
  const today = dateInZone(from, timeZone);
  let next = zonedTimeToUtc(today, SWEEP_AT_MINUTES, timeZone);
  if (next.getTime() <= from.getTime()) next = zonedTimeToUtc(addDays(today, 1), SWEEP_AT_MINUTES, timeZone);
  return next.getTime() - from.getTime();
}

let timer: NodeJS.Timeout | null = null;

function scheduleNext(): void {
  timer = setTimeout(() => {
    void enqueueJob('retention_sweep', {}, { dedupeKey: 'retention_sweep' }).catch((err) =>
      logger.warn({ err }, 'MailCRM could not queue the retention sweep'),
    );
    scheduleNext();
  }, msUntilNextSweep());
}

onMailcrmLifecycle({
  start: () => {
    scheduleNext();
  },
  stop: () => {
    if (timer) clearTimeout(timer);
    timer = null;
  },
});
