/**
 * WACRM (docs/wacrm.md). Each area's routes file adds its routes to the one `wacrmRouter` when it
 * is imported, so this list is the router's registration order. A static path must be registered
 * before a `/:id` sibling that would otherwise swallow it.
 */
import { wacrmRouter } from './wacrm.routes';
import './media.routes';
import './catalog.routes';
import './templates.routes';
import './contacts.routes';
import './inbox.routes';
import './events.routes';
import './pipelines.routes';
import './broadcasts.routes';
import './campaigns.routes';
import './dashboard.routes';

export { wacrmRouter };
