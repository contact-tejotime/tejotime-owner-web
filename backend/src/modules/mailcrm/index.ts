/**
 * MailCRM (docs/mailcrm.md). Each area's routes file adds its routes to the one `mailcrmRouter`
 * (or, for public endpoints, `mailcrmPublicRouter`) when it is imported, so this list is the
 * registration order. A static path must be registered before a `/:id` sibling that would
 * otherwise swallow it.
 */
import { mailcrmRouter } from './mailcrm.routes';
import { mailcrmPublicRouter } from './public.routes';
import { mailcrmApiRouter } from './api-mount';
import './mailboxes.routes';
import './tracking-setup.routes';
import './campaigns.routes';
import './leads.routes';
import './schedule.routes';
import './settings.routes';
import './api-keys.routes';
import './backup.routes';
import './ai/ai.routes';
import './verification.routes';
import './webhooks.routes';
import './known-ips.routes';
import './analytics.routes';
import './notifications.routes';
import './health.routes';
import './retention';
import './unibox/unibox.routes';
import './tracking.routes';
import './queue/recalc';
import './queue/audit';
import './send-worker';
import './unibox/store';
import './unibox/sync';

export { mailcrmRouter, mailcrmPublicRouter, mailcrmApiRouter };
export { trackingHostGuard } from './tracking-domains';
export { startMailcrm, stopMailcrm } from './lifecycle';
