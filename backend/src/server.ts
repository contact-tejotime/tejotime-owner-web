import { createServer } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { initRealtime } from './realtime/io';
import { startScheduler } from './jobs/scheduler';
import { startMarketingWorker, stopMarketingWorker } from './modules/whatsapp-marketing/marketing-worker';

const app = createApp();
const httpServer = createServer(app);

initRealtime(httpServer);
startScheduler();
// WhatsApp Messaging's background sender (docs/whatsapp-marketing.md): in-process like the cron
// jobs, so it relies on the single replica too.
startMarketingWorker();

httpServer.listen(env.PORT, () => {
  logger.info(`TejoTime API listening on :${env.PORT} (${env.NODE_ENV})`);
});

function shutdown(signal: string) {
  logger.info(`${signal} received — shutting down`);
  // No new send starts; one already on its way finishes or is failed as "interrupted" on restart.
  stopMarketingWorker();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
