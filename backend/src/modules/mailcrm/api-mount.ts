import { Router } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { apiKeyAuth, apiKeyInfo, requireRouteScope } from './api-keys';
import { mailcrmRouter } from './mailcrm.routes';
import { mcpRouter } from './mcp';

/**
 * MailCRM's API for scripts, n8n and MCP clients (docs/mailcrm.md §API keys), mounted by app.ts at
 * `/api/v1/mailcrm-api`. The SAME routes as the panel's `/admin/mailcrm`, behind an API key instead
 * of an owner session:
 *
 *   1. rejected keys are counted per IP (`mailcrmApiAuth`);
 *   2. the key is checked and its owner put on the request (`apiKeyAuth`);
 *   3. every key gets its own request budget (`mailcrmApiKey`);
 *   4. `GET /me` describes the calling key, whatever its scopes (the n8n node's credential test);
 *   5. `/mcp` is the MCP endpoint, whose tools check their own scopes;
 *   6. any other route needs the scope its area and method map to (`requireRouteScope`).
 */
export const mailcrmApiRouter = Router();

mailcrmApiRouter.use(limiters.mailcrmApiAuth, apiKeyAuth, limiters.mailcrmApiKey);
mailcrmApiRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json(await apiKeyInfo(req.mailcrmApiKey!.id));
  }),
);
mailcrmApiRouter.use('/mcp', mcpRouter);
mailcrmApiRouter.use(requireRouteScope, mailcrmRouter);
