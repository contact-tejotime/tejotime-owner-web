import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { logger } from './config/logger';
import { corsOrigins } from './config/env';
import { API_PREFIX } from './config/constants';
import { requestId } from './middleware/request-id';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { limiters } from './middleware/rate-limit';
import { healthRouter } from './observability/health';
import { authRouter } from './modules/auth/auth.routes';
import { businessRouter } from './modules/business/business.routes';
import { servicesRouter } from './modules/services/services.routes';
import { staffRouter } from './modules/staff/staff.routes';
import { usersRouter } from './modules/users/users.routes';
import { queueRouter } from './modules/queue/queue.routes';
import { appointmentsRouter } from './modules/appointments/appointments.routes';
import { customersRouter } from './modules/customers/customers.routes';
import { dashboardRouter } from './modules/dashboard/dashboard.routes';
import { commissionRouter } from './modules/commission/commission.routes';
import { cardPaymentsRouter } from './modules/card-payments/card-payments.routes';
import { notificationsRouter } from './modules/notifications/notifications.routes';
import { subscriptionRouter } from './modules/subscription/subscription.routes';
import { uploadsRouter } from './modules/uploads/uploads.routes';
import { publicRouter } from './modules/public/public.routes';
import { webhooksRouter } from './modules/webhooks/webhooks.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { mediaRouter } from './modules/media/media.routes';
import { mailcrmApiRouter, mailcrmPublicRouter, trackingHostGuard } from './modules/mailcrm';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(cors({ origin: corsOrigins.length ? corsOrigins : true, credentials: true, maxAge: 86400 }));
  const jsonBody = express.json({
    limit: '1mb',
    // The WhatsApp webhook's signature is over the exact bytes Meta sent, which re-serialising
    // req.body would not reproduce. Kept for that one path only.
    verify: (req, _res, buf) => {
      if ((req as { originalUrl?: string }).originalUrl?.startsWith(`${API_PREFIX}/webhooks/whatsapp`)) {
        (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf)
      }
    },
  });
  // A MailCRM Beacon relay signs the bytes it sends and is told 400 for a body that is not JSON, so
  // its route reads the body itself (modules/mailcrm/tracking.routes.ts).
  const beaconIngest = `${API_PREFIX}/public/mailcrm/api/beacon/ingest`;
  app.use((req, res, next) => (req.originalUrl.startsWith(beaconIngest) ? next() : jsonBody(req, res, next)));
  app.use(requestId);
  app.use(pinoHttp({ logger, customProps: (req) => ({ requestId: (req as any).requestId }) }))
  app.use(limiters.global);
  // A MailCRM mailbox's tracking hostname (a CNAME to this API) answers its tracking links only.
  app.use(trackingHostGuard);

  // Health (unversioned).
  app.use('/', healthRouter);

  // Image reads (unversioned + public): the URLs are persisted in the database,
  // so this path must stay stable and must not sit behind auth.
  app.use('/media', mediaRouter);

  // Versioned API.
  app.use(`${API_PREFIX}/auth`, authRouter);
  app.use(`${API_PREFIX}/business`, businessRouter);
  app.use(`${API_PREFIX}/services`, servicesRouter);
  app.use(`${API_PREFIX}/staff`, staffRouter);
  app.use(`${API_PREFIX}/users`, usersRouter);
  app.use(`${API_PREFIX}/queue`, queueRouter);
  app.use(`${API_PREFIX}/appointments`, appointmentsRouter);
  app.use(`${API_PREFIX}/customers`, customersRouter);
  app.use(`${API_PREFIX}/dashboard`, dashboardRouter);
  app.use(`${API_PREFIX}/commission`, commissionRouter);
  app.use(`${API_PREFIX}/card-payments`, cardPaymentsRouter);
  app.use(`${API_PREFIX}/notifications`, notificationsRouter);
  app.use(`${API_PREFIX}/subscription`, subscriptionRouter);
  app.use(`${API_PREFIX}/uploads`, uploadsRouter);
  // MailCRM's tracking and unsubscribe pages: before the generic public router so its paths never
  // fall through to it (docs/mailcrm.md §Public endpoints).
  app.use(`${API_PREFIX}/public/mailcrm`, mailcrmPublicRouter);
  app.use(`${API_PREFIX}/public`, publicRouter);
  app.use(`${API_PREFIX}/webhooks`, webhooksRouter);
  app.use(`${API_PREFIX}/admin`, adminRouter);
  // MailCRM's API for scripts, n8n and MCP clients: the panel's MailCRM routes behind an API key
  // with scopes instead of an owner session (docs/mailcrm.md §API keys).
  app.use(`${API_PREFIX}/mailcrm-api`, mailcrmApiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
