import cron from 'node-cron';
import { exec, many } from '../db/pool';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { broadcastQueue } from '../modules/queue/queue.service';
import { appointmentReminderSweep } from '../modules/notifications/sms-dispatch';
import { recurringSweep } from '../modules/appointments/series.service';
import { mirrorSweep } from '../modules/wacrm/media.service';
import { purgePendingStatuses } from '../modules/wacrm/wacrm-webhook';
import { AUTO_REPLY_SWEEP_SECONDS, autoReplySweep } from '../modules/wacrm/auto-reply.service';
import { campaignSweep } from '../modules/wacrm/campaigns.service';

/**
 * In-process scheduled jobs (single instance). Swap for BullMQ + Redis workers
 * when scaling — see docs/09-background-jobs.md. The 15-minute appointment
 * reminder SMS runs here (docs/sms-opt-in-a2p.md); email is still DEFERRED.
 */

/**
 * Cancel abandoned tickets older than TICKET_ABANDON_HOURS. Covers in_service
 * too: an entry the owner never checked out would otherwise stay active forever
 * and permanently inflate the queue counts shown in the owner app and admin panel.
 */
async function staleCleanup() {
  const cutoff = new Date(Date.now() - env.TICKET_ABANDON_HOURS * 3_600_000).toISOString();
  // Not an entry whose card the owner is charging (0043): cancelling it mid-charge would leave the
  // charge with no visit to land on. Once that attempt is paid or given up, the next sweep takes it.
  const rows = await many(
    `select q.id, q.business_id from queue_entry q
      where q.status in ('waiting', 'in_service') and q.joined_at < $1
        and not exists (select 1 from card_payment cp
                          where cp.queue_entry_id = q.id and cp.status = 'pending')`,
    [cutoff],
  );
  if (!rows.length) return;

  const ids = rows.map((r) => r.id);
  await exec(`update queue_entry set status = 'cancelled', updated_at = $1 where id = any($2::uuid[])`, [
    new Date().toISOString(),
    ids,
  ]);

  const businessIds = [...new Set(rows.map((r) => r.business_id))];
  for (const bid of businessIds) await broadcastQueue(bid);
  logger.info({ count: ids.length }, 'Stale tickets cleaned up');
}

/**
 * Recompute ETA / fire the wait-window ticket socket events (and the check-in "starts in 15
 * minutes" text, docs/sms-opt-in-a2p.md) for businesses that have waiting online live-queue
 * entries. Needed because wall-clock decay of the in-service chair can cross a threshold with no
 * owner mutation.
 * Idempotent via notified_eta_15_at / notified_eta_2_at claims inside broadcastQueue.
 */
export async function etaNotifySweep(): Promise<void> {
  const rows = await many(
    `select business_id from queue_entry
      where status = 'waiting'
        and source = 'online'
        and customer_phone is not null
        and (notified_eta_15_at is null or notified_eta_2_at is null)`,
  );
  if (!rows.length) return;

  const businessIds = [...new Set(rows.map((r) => r.business_id))];
  for (const bid of businessIds) {
    try {
      await broadcastQueue(bid);
    } catch (err) {
      logger.error({ err, businessId: bid }, 'etaNotifySweep broadcast failed');
    }
  }
  logger.debug({ businesses: businessIds.length }, 'ETA notify sweep completed');
}

async function purgeOtp() {
  await exec('delete from otp_verification where expires_at < $1', [new Date().toISOString()]);
}

async function purgeSessions() {
  await exec('delete from auth_session where expires_at < $1', [new Date().toISOString()]);
}

export function startScheduler(): void {
  // Every 60 seconds: recompute ETA alerts for active online queues (wall-clock decay).
  cron.schedule('* * * * *', () => {
    etaNotifySweep().catch((err) => logger.error({ err }, 'etaNotifySweep failed'));
  });
  // Every 60 seconds: 15-minute appointment reminder SMS (one-shot per booking).
  cron.schedule('* * * * *', () => {
    appointmentReminderSweep().catch((err) => logger.error({ err }, 'appointmentReminderSweep failed'));
  });
  // Every 15 minutes: stale ticket cleanup.
  cron.schedule('*/15 * * * *', () => {
    staleCleanup().catch((err) => logger.error({ err }, 'staleCleanup failed'));
  });
  // Every 30 minutes: purge expired OTPs.
  cron.schedule('*/30 * * * *', () => {
    purgeOtp().catch((err) => logger.error({ err }, 'purgeOtp failed'));
  });
  // Daily 00:10: purge expired sessions.
  cron.schedule('10 0 * * *', () => {
    purgeSessions().catch((err) => logger.error({ err }, 'purgeSessions failed'));
  });
  // Hourly, and once at startup: book each recurring series' next visits (up to today+20). It is
  // idempotent, so running it more often than "daily" costs nothing and means a run lost to a
  // deploy is made up within the hour. The 7-day margin (lib/recurrence.ts) absorbs longer gaps.
  cron.schedule('7 * * * *', () => {
    recurringSweep().catch((err) => logger.error({ err }, 'recurringSweep failed'));
  });
  recurringSweep().catch((err) => logger.error({ err }, 'recurringSweep (startup) failed'));
  // Every 5 minutes: copy WACRM inbound media the webhook's own copy missed (docs/wacrm.md). Meta
  // keeps a file only for a while, so a copy that failed once is retried, up to 5 tries.
  cron.schedule('*/5 * * * *', () => {
    mirrorSweep().catch((err) => logger.error({ err }, 'wacrm mirrorSweep failed'));
  });
  // Every 15 seconds: WACRM's auto-reply (docs/wacrm.md §6a) to each store that wrote and that we had
  // not written to within the gap. The webhook already asks for a pass the moment a store's message
  // lands, so at the default wait of 0 this is the backup (a pass the webhook missed, a restart); with
  // a wait set it is what ends it, often, so "after 5 minutes" means 5, not 6. Switched off, a pass is
  // one settings read.
  cron.schedule(`*/${AUTO_REPLY_SWEEP_SECONDS} * * * * *`, () => {
    autoReplySweep().catch((err) => logger.error({ err }, 'wacrm autoReplySweep failed'));
  });
  // Every minute: WACRM campaigns (docs/wacrm.md "Campaigns"). A campaign's next batch goes once its
  // own time has come (0059; batches go in order, and a by-hand batch holds back the ones after it),
  // as far as WHATSAPP_DAILY_CAP allows; the rest of it goes as Meta's rolling 24 hours free room.
  // Then: a second 131026 marks a store Undeliverable, and finished batches/campaigns are stamped.
  cron.schedule('* * * * *', () => {
    campaignSweep().catch((err) => logger.error({ err }, 'wacrm campaignSweep failed'));
  });
  // Hourly: drop WACRM delivery statuses no message claimed within an hour.
  cron.schedule('23 * * * *', () => {
    purgePendingStatuses().catch((err) => logger.error({ err }, 'wacrm purgePendingStatuses failed'));
  });
  logger.info(
    'Scheduler started (eta-notify-sweep, appointment-reminder, stale-cleanup, otp-purge, session-purge, recurring-sweep, wacrm-media-sweep, wacrm-auto-reply, wacrm-campaigns, wacrm-status-purge)',
  );
}
