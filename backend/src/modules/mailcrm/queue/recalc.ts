import { logger } from '../../../config/logger';
import { enqueueJob, registerJob } from '../jobs';
import { onMailcrmLifecycle } from '../lifecycle';
import { setSetting, SETTING } from '../settings.service';
import { extendHorizon, placeLeads, rebuildAll, recalculateCampaign } from './planner';
import { requestAutoReplan } from './requests';

/**
 * The queue-rebuild jobs (docs/mailcrm.md §Queue). Everything that can move a send asks for one of
 * these through queue/requests.ts; the durable job runner runs them one at a time, deduplicated.
 */

/**
 * After a rebuild, automatic batches are planned again (0064): whatever moved a send (a step, a
 * mailbox's limit, the window, a pause, leads removed) can change the room each day has. A failed
 * ask only waits for the next one (hourly at the latest), so it never fails the rebuild.
 */
const replanAfter = (reason: string) =>
  requestAutoReplan(reason).catch((err) => logger.warn({ err }, 'MailCRM could not queue the batch re-plan'));

registerJob('recalculate_global', async () => {
  try {
    await rebuildAll();
  } catch (err) {
    // The Health page and the queue audit look at this; the job itself retries.
    await setSetting(SETTING.globalRecalcFailedAt, new Date().toISOString()).catch(() => undefined);
    throw err;
  }
  await replanAfter('recalculate_global');
});

registerJob('recalculate_campaign', async (payload: { campaignId?: string }) => {
  if (!payload.campaignId) throw new Error('recalculate_campaign needs a campaignId');
  await recalculateCampaign(payload.campaignId);
  await replanAfter('recalculate_campaign');
});

registerJob('recalculate_reserve', async (payload: { campaignId?: string; campaignLeadIds?: string[] }) => {
  if (!payload.campaignId) throw new Error('recalculate_reserve needs a campaignId');
  await placeLeads(payload.campaignId, payload.campaignLeadIds ?? []);
});

registerJob('queue_horizon_extend', async () => {
  const r = await extendHorizon();
  if (r.toppedUp) logger.info(r, 'MailCRM queue horizon extended');
});

// Once at start and then daily, as Quickly does (its 24 h interval job).
const DAY_MS = 86_400_000;
let horizonTimer: NodeJS.Timeout | null = null;
const askForTopUp = () =>
  void enqueueJob('queue_horizon_extend', {}, { dedupeKey: 'queue_horizon_extend' }).catch((err) =>
    logger.warn({ err }, 'MailCRM could not queue the horizon top-up'),
  );

onMailcrmLifecycle({
  start: () => {
    askForTopUp();
    horizonTimer = setInterval(askForTopUp, DAY_MS);
  },
  stop: () => {
    if (horizonTimer) clearInterval(horizonTimer);
    horizonTimer = null;
  },
});
