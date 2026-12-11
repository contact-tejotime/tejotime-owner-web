import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { API_PREFIX } from '../../config/constants';
import { adminId, mailcrmRouter } from './mailcrm.routes';
import { API_KEY_AREAS, API_KEY_SCOPES, createApiKey, listApiKeys, refuseApiKey, revokeApiKey } from './api-keys';
import { apiKeyIdParam, createApiKeyBody } from './settings.schemas';
import { publicBaseUrl } from './config';
import { MCP_SERVER_NAME, MCP_TOOLS } from './mcp';

/**
 * Settings → Integrating → API keys and MCP (Quickly's /api/auth/api-keys and
 * /api/settings/mcp-setup; docs/mailcrm.md §API keys). The key routes are the owner's, from the
 * panel only: `refuseApiKey` turns away a request made WITH a key, whatever its scopes.
 */

mailcrmRouter.get(
  '/settings/api-keys',
  refuseApiKey,
  limiters.mailcrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await listApiKeys(adminId(req)));
  }),
);

/** The scopes a key can be given, by area (the panel's checkbox grid). */
mailcrmRouter.get(
  '/settings/api-keys/scopes',
  refuseApiKey,
  limiters.mailcrmRead,
  (_req: Request, res: Response) => {
    res.json({ areas: API_KEY_AREAS, scopes: API_KEY_SCOPES });
  },
);

mailcrmRouter.post(
  '/settings/api-keys',
  refuseApiKey,
  limiters.mailcrmWrite,
  validate({ body: createApiKeyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await createApiKey(adminId(req), req.body));
  }),
);

mailcrmRouter.delete(
  '/settings/api-keys/:id',
  refuseApiKey,
  limiters.mailcrmWrite,
  validate({ params: apiKeyIdParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await revokeApiKey(adminId(req), String(req.params.id)));
  }),
);

/** Where the API and the MCP endpoint live, and config fragments for MCP clients. */
export function mcpSetup() {
  const apiBaseUrl = `${publicBaseUrl()}${API_PREFIX}/mailcrm-api`;
  const mcpHttpUrl = `${apiBaseUrl}/mcp`;
  return {
    apiBaseUrl,
    mcpHttpUrl,
    serverName: MCP_SERVER_NAME,
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope })),
    // Cursor (and other clients that speak Streamable HTTP) connect directly with a header.
    cursorDirectFragment: {
      mcpServers: { [MCP_SERVER_NAME]: { url: mcpHttpUrl, headers: { 'X-API-Key': '__PASTE_API_KEY_FROM_SETTINGS__' } } },
    },
    // Any stdio-only client, through `npx mcp-remote` (Quickly's fragment). The key sits in env, and
    // the header has no space, which Windows argument parsing would split.
    cursorMcpFragment: {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: 'npx',
          args: ['-y', 'mcp-remote', mcpHttpUrl, '--header', 'X-API-Key:${MAILCRM_MCP_API_KEY}', '--transport', 'http-only'],
          env: { MAILCRM_MCP_API_KEY: '__PASTE_API_KEY_FROM_SETTINGS__' },
        },
      },
    },
  };
}

mailcrmRouter.get(
  '/settings/mcp-setup',
  limiters.mailcrmRead,
  (_req: Request, res: Response) => {
    res.json(mcpSetup());
  },
);
