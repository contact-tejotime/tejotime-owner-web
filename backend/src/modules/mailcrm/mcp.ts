import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { corsOrigins } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../domain/errors';
import { asyncHandler } from '../../http/async-handler';
import { keyHasScope } from './api-keys';
import { ENROLLMENT_STATUSES, LEAD_INTERESTS } from './campaign-lead-status';
import { customDataRecord } from './campaign-leads.schemas';
import { addLeads } from './campaign-leads.service';
import { appVersion } from './health.service';
import * as leads from './leads.service';

/**
 * MailCRM's MCP server (Quickly's app/mcp_leads.py; docs/mailcrm.md §MCP): the five lead tools, for
 * AI clients such as Cursor or Claude, at `POST /api/v1/mailcrm-api/mcp`.
 *
 * Streamable HTTP, stateless: every POST carries one JSON-RPC message (or a batch) and is answered
 * with plain JSON; there are no sessions and no server-sent stream, so GET and DELETE are 405 (both
 * allowed by the transport). It sits behind the API-key gate (api-keys.ts), and each tool needs the
 * scope of the REST route it stands for. Quickly's tools called its own REST API over HTTP with the
 * caller's key; these call the same service functions those routes call, in-process.
 *
 * Tool arguments are snake_case, as in Quickly, so prompts and client configs carry over; the
 * results are the REST API's camelCase DTOs.
 */

export const MCP_SERVER_NAME = 'mailcrm-leads';

/** Newest first: an unknown requested version is answered with the newest (the spec's rule). */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS =
  'MailCRM leads tools. Authenticate every request with the X-API-Key header (MailCRM → Settings → ' +
  'Integrating → API keys). Lead and campaign ids are UUIDs. Each tool needs the API key to have the ' +
  'scope it lists.';

const uuid = z.string().uuid('Must be a UUID');

const listArgs = z
  .object({
    q: z.string().trim().max(255).optional(),
    status: z.enum(['all', ...leads.LEAD_LIST_STATUSES]).optional(),
    bad_only: z.boolean().optional(),
    interest: z.enum(['all', 'unset', 'none', ...LEAD_INTERESTS]).optional(),
    page: z.number().int().min(1).optional(),
    page_size: z.number().int().min(1).max(500).optional(),
  })
  .strict();

const leadArgs = z.object({ lead_id: uuid }).strict();

const updateArgs = z
  .object({
    lead_id: uuid,
    name: z.string().max(1000).optional(),
    enrollment_status: z.enum(ENROLLMENT_STATUSES).optional(),
    custom_data: customDataRecord.optional(),
  })
  .strict();

const addArgs = z
  .object({
    campaign_id: uuid,
    leads: z
      .array(
        z
          .object({
            email: z.string().max(1000),
            name: z.string().max(1000).optional(),
            custom_data: customDataRecord.optional(),
          })
          .strict(),
      )
      .min(1, 'leads array must not be empty')
      .max(10_000, 'At most 10,000 leads at once'),
    skip_duplicates: z.boolean().default(true),
    verify_emails: z.boolean().default(false),
  })
  .strict();

interface McpTool {
  name: string;
  title: string;
  description: string;
  /** The API-key scope the tool needs (that of the REST route it stands for). */
  scope: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: unknown): Promise<unknown>;
}

const leadIdProp = { type: 'string', format: 'uuid', description: 'The lead id (a UUID)' };
const customDataProp = {
  type: 'object',
  description: 'Custom fields: string, number, boolean or null values (up to 200)',
  additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'list_leads',
    title: 'List leads',
    description:
      'Leads with optional filters; filters stack with AND. Without page/page_size: every matching lead. ' +
      'With either: one page of lean rows (page_size up to 500, default 100).',
    scope: 'leads:read',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search email, name, company or domain' },
        status: {
          type: 'string',
          enum: ['all', ...leads.LEAD_LIST_STATUSES],
          description: 'An enrollment status any campaign has, or invalid (address), or replied',
        },
        bad_only: { type: 'boolean', description: 'Only bounced or invalid-looking leads' },
        interest: { type: 'string', enum: ['all', 'unset', 'none', ...LEAD_INTERESTS], description: 'none / unset = no interest set' },
        page: { type: 'integer', minimum: 1 },
        page_size: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(raw) {
      const a = listArgs.parse(raw ?? {});
      const filters = { q: a.q || undefined, status: a.status, badOnly: a.bad_only ?? false, interest: a.interest };
      if (a.page === undefined && a.page_size === undefined) return leads.listLeads({ ...filters, fields: 'full' });
      const page = await leads.leadPage({ ...filters, page: a.page ?? 1, pageSize: a.page_size ?? 100 });
      return page.items;
    },
  },
  {
    name: 'get_lead',
    title: 'Get a lead',
    description: 'One lead by id, with its campaign enrollments and interactions.',
    scope: 'leads:read',
    inputSchema: { type: 'object', properties: { lead_id: leadIdProp }, required: ['lead_id'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(raw) {
      return leads.getLead(leadArgs.parse(raw ?? {}).lead_id);
    },
  },
  {
    name: 'update_lead',
    title: 'Update a lead',
    description:
      'Change a lead: name, enrollment_status (on every campaign it is in) and/or custom_data. Enrollment ' +
      'changes recalculate the sending queue.',
    scope: 'leads:write',
    inputSchema: {
      type: 'object',
      properties: {
        lead_id: leadIdProp,
        name: { type: 'string' },
        enrollment_status: { type: 'string', enum: [...ENROLLMENT_STATUSES] },
        custom_data: customDataProp,
      },
      required: ['lead_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(raw) {
      const a = updateArgs.parse(raw ?? {});
      if (a.name === undefined && a.enrollment_status === undefined && a.custom_data === undefined) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Provide at least one of: name, enrollment_status, custom_data');
      }
      return leads.patchLead(a.lead_id, { name: a.name, enrollmentStatus: a.enrollment_status, customData: a.custom_data });
    },
  },
  {
    name: 'delete_lead',
    title: 'Delete a lead',
    description: 'Delete a lead with its emails, replies and queue slots; recalculates the queue when it was enrolled.',
    scope: 'leads:write',
    inputSchema: { type: 'object', properties: { lead_id: leadIdProp }, required: ['lead_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(raw) {
      return leads.deleteLead(leadArgs.parse(raw ?? {}).lead_id);
    },
  },
  {
    name: 'add_campaign_leads',
    title: 'Add leads to a campaign',
    description:
      'Add leads to a campaign. Each item needs at least email; name and a custom_data object are optional. ' +
      'skip_duplicates (default true) skips addresses already in any campaign; verify_emails checks them first.',
    scope: 'campaigns:write',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string', format: 'uuid', description: 'The campaign id (a UUID)' },
        leads: {
          type: 'array',
          minItems: 1,
          maxItems: 10000,
          items: {
            type: 'object',
            properties: { email: { type: 'string' }, name: { type: 'string' }, custom_data: customDataProp },
            required: ['email'],
            additionalProperties: false,
          },
        },
        skip_duplicates: { type: 'boolean', default: true },
        verify_emails: { type: 'boolean', default: false },
      },
      required: ['campaign_id', 'leads'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(raw) {
      const a = addArgs.parse(raw ?? {});
      return addLeads(
        a.campaign_id,
        a.leads.map((l) => ({ email: l.email, name: l.name, customData: l.custom_data ?? {} })),
        { skipDuplicates: a.skip_duplicates, verifyEmails: a.verify_emails, confirmOnly: false },
      );
    },
  },
];

// ---- JSON-RPC ----

type RpcId = string | number;

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

const isId = (v: unknown): v is RpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** A tool's failure as the REST API would have answered it, for the model to read and act on. */
function toolError(err: unknown) {
  if (err instanceof z.ZodError) {
    const issue = err.issues[0];
    const field = issue?.path.join('.');
    return { error: true, statusCode: 400, code: 'VALIDATION_ERROR', message: `${field ? `${field}: ` : ''}${issue?.message ?? 'Invalid arguments'}` };
  }
  if (err instanceof AppError) {
    return { error: true, statusCode: err.httpStatus, code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
  }
  logger.error({ err }, 'mailcrm mcp: tool failed');
  return { error: true, statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal error' };
}

const textContent = (data: unknown) => [{ type: 'text', text: JSON.stringify(data, null, 2) ?? 'null' }];

/** The tools this key may call: tools/list shows only those, so a model is not offered what it cannot use. */
function toolsFor(req: Request): McpTool[] {
  return MCP_TOOLS.filter((t) => keyHasScope(req, t.scope));
}

async function callTool(req: Request, id: RpcId, params: unknown) {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const tool = MCP_TOOLS.find((t) => t.name === p.name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(p.name)}`);
  if (!keyHasScope(req, tool.scope)) {
    const denied = { error: true, statusCode: 403, code: 'MISSING_SCOPE', message: `This API key does not have the ${tool.scope} scope` };
    return rpcResult(id, { content: textContent(denied), isError: true });
  }
  try {
    const data = await tool.run(p.arguments);
    return rpcResult(id, { content: textContent(data), isError: false });
  } catch (err) {
    return rpcResult(id, { content: textContent(toolError(err)), isError: true });
  }
}

/** One message: a response for a request, null for a notification (or a client's response). */
async function handle(req: Request, m: unknown): Promise<object | null> {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return rpcError(null, -32600, 'Invalid Request');
  const msg = m as RpcMessage;
  const hasId = msg.id !== undefined && msg.id !== null;
  if (msg.jsonrpc !== '2.0') return rpcError(isId(msg.id) ? msg.id : null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
  if (typeof msg.method !== 'string') return null; // a response to us (we never ask): nothing to answer
  if (!hasId) return null; // notifications/initialized, notifications/cancelled, …
  if (!isId(msg.id)) return rpcError(null, -32600, 'Invalid Request: id must be a string or a number');
  const id = msg.id;
  switch (msg.method) {
    case 'initialize': {
      const asked = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const protocolVersion = typeof asked === 'string' && MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: 'MailCRM leads', version: appVersion() },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: toolsFor(req).map((t) => ({
          name: t.name,
          title: t.title,
          description: `${t.description} (Needs the ${t.scope} scope.)`,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, ...t.annotations },
        })),
      });
    case 'tools/call':
      return callTool(req, id, msg.params);
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export const mcpRouter = Router();

mcpRouter.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    // DNS-rebinding guard (the transport's rule). Clients outside a browser send no Origin; a browser
    // page may only call from an origin the API already trusts (CORS_ALLOWED_ORIGINS). Always behind a key.
    const origin = req.get('origin');
    if (origin && corsOrigins.length && !corsOrigins.includes(origin)) {
      res.status(403).json(rpcError(null, -32600, 'Origin not allowed'));
      return;
    }
    const version = req.get('mcp-protocol-version');
    if (version && !MCP_PROTOCOL_VERSIONS.includes(version)) {
      res.status(400).json(rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${version}`));
      return;
    }
    const body: unknown = req.body;
    const batch = Array.isArray(body);
    const messages = batch ? (body as unknown[]) : [body];
    if (messages.length === 0 || messages.length > 50) {
      res.status(400).json(rpcError(null, -32600, messages.length ? 'At most 50 messages per batch' : 'Empty batch'));
      return;
    }
    const answers: object[] = [];
    for (const m of messages) {
      const a = await handle(req, m);
      if (a) answers.push(a);
    }
    if (!answers.length) {
      res.status(202).end();
      return;
    }
    res.status(200).json(batch ? answers : answers[0]);
  }),
);

/** No server-sent stream and no sessions to end (stateless): both are the transport's 405. */
const notAllowed = (_req: Request, res: Response) => {
  res.status(405).set('Allow', 'POST').json(rpcError(null, -32000, 'Method not allowed: send JSON-RPC messages with POST'));
};
mcpRouter.get('/', notAllowed);
mcpRouter.delete('/', notAllowed);
