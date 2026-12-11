import { logger } from '../../config/logger';
import { syncEnvMailboxes } from './env-mailboxes';
import { startJobRunner, stopJobRunner } from './jobs';

/**
 * Starting and stopping MailCRM's background work with the API process (server.ts). It always runs:
 * MailCRM has no on/off switch. Each phase's workers (sender, sync, audit…) hook in here.
 */

type Hook = { start: () => void | Promise<void>; stop: () => void | Promise<void> };
const hooks: Hook[] = [];

/** Workers register themselves; started after the env mailboxes exist, stopped in reverse. */
export function onMailcrmLifecycle(hook: Hook): void {
  hooks.push(hook);
}

let started = false;

export async function startMailcrm(): Promise<void> {
  if (started) return;
  started = true;
  try {
    await syncEnvMailboxes();
  } catch (err) {
    // A database hiccup at boot must not keep the rest of the API down; the next restart retries.
    logger.error({ err }, 'MailCRM env mailbox sync failed');
  }
  startJobRunner();
  for (const h of hooks) {
    try {
      await h.start();
    } catch (err) {
      logger.error({ err }, 'MailCRM worker failed to start');
    }
  }
  logger.info('MailCRM started');
}

export async function stopMailcrm(): Promise<void> {
  if (!started) return;
  started = false;
  for (const h of [...hooks].reverse()) {
    try {
      await h.stop();
    } catch (err) {
      logger.error({ err }, 'MailCRM worker failed to stop');
    }
  }
  await stopJobRunner();
}
