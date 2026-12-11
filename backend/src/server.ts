import { createServer } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { initRealtime } from './realtime/io';
import { startScheduler } from './jobs/scheduler';
import { startMarketingWorker, stopMarketingWorker } from './modules/whatsapp-marketing/marketing-worker';
import { startMailcrm, stopMailcrm } from './modules/mailcrm';
import { customerDataKeyFits } from './observability/customer-data-key';

const app = createApp();
const httpServer = createServer(app);

// Before anything can write: a server holding another database's key must not add customers to this one.
customerDataKeyFits().then((fits) => {
  if (!fits) {
    // console, not the logger: pino-pretty writes from a worker and would lose the line on exit.
    console.error("❌ ENCRYPTION_DATA_KEY is not this database's key, so its customers can't be read. Not starting.");
    process.exit(1);
  }
  initRealtime(httpServer);
  startScheduler();
  // WhatsApp Messaging's background sender (docs/whatsapp-marketing.md): in-process like the cron
  // jobs, so it relies on the single replica too.
  startMarketingWorker();
  // MailCRM's job runner, sender and mailbox sync (docs/mailcrm.md), same single-replica rule.
  void startMailcrm();

  httpServer.listen(env.PORT, () => {
    logger.info(`TejoTime API listening on :${env.PORT} (${env.NODE_ENV})`);
  });
});

function shutdown(signal: string) {
  logger.info(`${signal} received — shutting down`);
  // No new send starts; one already on its way finishes or is failed as "interrupted" on restart.
  stopMarketingWorker();
  void stopMailcrm();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
