import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { seal, unseal } from '../../domain/customer-data';
import { Errors } from '../../domain/errors';
import { exec, many, one } from '../../db/pool';
import { isSafeFetchError, safePost } from '../../lib/safe-fetch';
import { MAILCRM_EVENTS, onMailcrmEvent, type MailcrmEvent } from './events';
import { enqueueJob, registerJob } from './jobs';
import { checkTargetAtSave, isLoopbackUrl } from './outbound';
import { signHookBody } from './pre-send-hook';

/**
 * Outbound webhooks (Quickly's app/webhooks.py; docs/mailcrm.md §Webhooks). Each webhook gets the
 * events it subscribed to (none chosen = every event) as a POST:
 *
 *   {"event": "...", "data": {...}, "timestamp": "...", "delivery_id": "..."}
 *
 * Headers: `Authorization: Bearer <secret>` (Quickly's), plus `X-MailCRM-Signature:
 * v1=<hex HMAC-SHA256 of "<X-MailCRM-Timestamp>.<body>">` with the same secret, and
 * `X-MailCRM-Delivery`, `X-MailCRM-Event`, `X-MailCRM-Timestamp`. A delivery is a durable job:
 * 5 tries, 30 s / 1 / 2 / 4 min apart, with the same `delivery_id`, so a receiver can drop a
 * repeat. `<` and `>` are removed from every string in the payload, as in Quickly.
 *
 * Fixed from Quickly:
 *  - Only a 2xx answer counts as delivered. Redirects are not followed, and Quickly counted a 3xx
 *    as delivered.
 *  - The secret is stored sealed and never returned. Quickly returned it with every webhook.
 *  - `lead.verification_changed` and `feature.error` can be subscribed to.
 *  - Test and Simulate show the real result (status or error) and the payload that was sent.
 *
 * Addresses: https only. http://localhost (or any address on this machine) is allowed only in
 * development mode, which plays the part of Quickly's QUICKLY_WEBHOOK_ALLOW_LOCALHOST. The address
 * is checked when saved (lenient about DNS, as Quickly) and again on every request.
 */

export const WEBHOOK_JOB = 'webhook_delivery';
const TIMEOUT_MS = 10_000;

interface WebhookRow {
  id: string;
  url: string;
  secret_sealed: string | null;
  events: string[];
  active: boolean;
  description: string;
  created_at: Date;
  updated_at: Date;
}

const toDto = (r: WebhookRow) => ({
  id: r.id,
  url: r.url,
  secretSet: !!r.secret_sealed,
  events: r.events ?? [],
  active: r.active,
  description: r.description,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});
export type WebhookDto = ReturnType<typeof toDto>;

const devMode = () => env.MAILCRM_MODE === 'development';

/** Quickly's validate_webhook_url, before the DNS part. */
export function webhookUrlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'That does not look like a valid link';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'URL scheme must be http or https';
  if (!u.hostname) return 'URL must include a hostname';
  if (u.username || u.password) return 'Links with a username or password are not supported';
  const loopback = isLoopbackUrl(url);
  if (u.protocol === 'http:' && !loopback) return 'Production webhooks must use https';
  if (loopback && !devMode()) return 'Localhost webhook targets are not allowed';
  return null;
}

async function assertUrl(url: string): Promise<void> {
  const problem = webhookUrlProblem(url) ?? (await checkTargetAtSave(url, { allowLoopback: devMode() }));
  if (problem) throw Errors.validation(`Invalid webhook URL: ${problem}`, [{ field: 'url', message: problem }]);
}

function assertEvents(events: string[]): void {
  const invalid = events.filter((e) => !(MAILCRM_EVENTS as readonly string[]).includes(e));
  if (invalid.length) throw Errors.validation(`Invalid event types: ${invalid.join(', ')}`, [{ field: 'events', message: 'unknown event' }]);
}

function unsealSecret(v: string | null): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    logger.warn('MailCRM webhook secret could not be unsealed; deliveries go without it until it is saved again');
    return '';
  }
}

// ---- Active webhooks, read on every event (cached for 5 s) ----

let cache: { at: number; hooks: { id: string; events: string[] }[] } | null = null;
const CACHE_MS = 5_000;

export function clearWebhookCache(): void {
  cache = null;
}

async function activeWebhooks(): Promise<{ id: string; events: string[] }[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.hooks;
  const hooks = await many<{ id: string; events: string[] }>('select id, events from mailcrm_webhook where active');
  cache = { at: Date.now(), hooks };
  return hooks;
}

// ---- CRUD ----

export async function listWebhooks(): Promise<WebhookDto[]> {
  return (await many<WebhookRow>('select * from mailcrm_webhook order by created_at desc')).map(toDto);
}

export interface CreateWebhookInput {
  url: string;
  secret?: string;
  events: string[];
  active: boolean;
  description: string;
}

export async function createWebhook(input: CreateWebhookInput): Promise<WebhookDto> {
  const url = input.url.trim();
  await assertUrl(url);
  const events = [...new Set(input.events)];
  assertEvents(events);
  const secret = (input.secret ?? '').trim();
  const row = await one<WebhookRow>(
    `insert into mailcrm_webhook (url, secret_sealed, events, active, description) values ($1, $2, $3::text[], $4, $5) returning *`,
    [url, secret ? seal(secret) : null, events, input.active, input.description.trim()],
  );
  clearWebhookCache();
  return toDto(row!);
}

export interface UpdateWebhookInput {
  url?: string;
  /** A new secret; blank or left out keeps the saved one. */
  secret?: string;
  clearSecret?: boolean;
  events?: string[];
  active?: boolean;
  description?: string;
}

export async function updateWebhook(id: string, input: UpdateWebhookInput): Promise<WebhookDto> {
  const cur = await one<WebhookRow>('select * from mailcrm_webhook where id = $1', [id]);
  if (!cur) throw Errors.notFound('Webhook not found');
  const url = input.url === undefined ? cur.url : input.url.trim();
  if (input.url !== undefined) await assertUrl(url);
  const events = input.events === undefined ? cur.events : [...new Set(input.events)];
  assertEvents(events);
  const secret = (input.secret ?? '').trim();
  const sealed = input.clearSecret ? null : secret ? seal(secret) : cur.secret_sealed;
  const row = await one<WebhookRow>(
    `update mailcrm_webhook set url = $2, secret_sealed = $3, events = $4::text[], active = $5, description = $6, updated_at = now()
      where id = $1 returning *`,
    [id, url, sealed, events, input.active ?? cur.active, input.description === undefined ? cur.description : input.description.trim()],
  );
  clearWebhookCache();
  return toDto(row!);
}

export async function deleteWebhook(id: string): Promise<void> {
  if (!(await exec('delete from mailcrm_webhook where id = $1', [id]))) throw Errors.notFound('Webhook not found');
  clearWebhookCache();
}

// ---- Delivery ----

/** Quickly's _sanitize_for_webhook: `<` and `>` removed from every string, nested ones too. */
export function sanitizeForWebhook(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/[<>]/g, '');
  if (Array.isArray(value)) return value.map(sanitizeForWebhook);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitizeForWebhook(v)]));
  }
  return value;
}

export interface PostResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  payload: Record<string, unknown>;
}

/** One POST. Never throws: a failure comes back as `ok: false` with what went wrong. */
export async function postWebhook(target: { url: string; secret: string }, event: string, data: Record<string, unknown>, deliveryId?: string): Promise<PostResult> {
  const payload: Record<string, unknown> = {
    event: sanitizeForWebhook(event),
    data: sanitizeForWebhook(data),
    timestamp: new Date().toISOString(),
  };
  if (deliveryId) payload.delivery_id = deliveryId;
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'MailCRM-Webhook/1',
    'x-mailcrm-event': String(payload.event),
    'x-mailcrm-timestamp': timestamp,
  };
  if (deliveryId) headers['x-mailcrm-delivery'] = deliveryId;
  if (target.secret) {
    headers.authorization = `Bearer ${target.secret}`;
    headers['x-mailcrm-signature'] = signHookBody(target.secret, timestamp, body);
  }
  const problem = webhookUrlProblem(target.url);
  if (problem) return { ok: false, status: null, error: `Blocked: ${problem}`, payload };
  try {
    const res = await safePost(target.url, body, { headers, timeoutMs: TIMEOUT_MS, allowLoopback: devMode() });
    const ok = res.status >= 200 && res.status < 300;
    return { ok, status: res.status, error: ok ? null : `HTTP ${res.status}`, payload };
  } catch (err) {
    if (isSafeFetchError(err)) {
      if (err.code === 'TIMEOUT') return { ok: false, status: null, error: `No answer within ${TIMEOUT_MS / 1000}s`, payload };
      if (err.code === 'BLOCKED' || err.code === 'BAD_URL') return { ok: false, status: null, error: `Blocked: ${err.message}`, payload };
      return { ok: false, status: null, error: err.message, payload };
    }
    return { ok: false, status: null, error: (err as Error)?.message ?? 'Request failed', payload };
  }
}

interface DeliveryPayload {
  webhookId: string;
  event: string;
  data: Record<string, unknown>;
  deliveryId: string;
}

/** A webhook that was deleted or switched off since gets nothing; a failure throws, so the job retries. */
export async function deliverWebhook(p: DeliveryPayload): Promise<void> {
  const wh = await one<Pick<WebhookRow, 'url' | 'secret_sealed' | 'active'>>('select url, secret_sealed, active from mailcrm_webhook where id = $1', [p.webhookId]);
  if (!wh || !wh.active) return;
  const r = await postWebhook({ url: wh.url, secret: unsealSecret(wh.secret_sealed) }, p.event, p.data ?? {}, p.deliveryId);
  if (!r.ok) throw new Error(`Webhook delivery failed (${p.event}): ${r.error}`);
}

registerJob(WEBHOOK_JOB, (payload: DeliveryPayload) => deliverWebhook(payload));

// Every event, to every active webhook subscribed to it, as its own job.
onMailcrmEvent(async (event, data) => {
  for (const h of await activeWebhooks()) {
    if (h.events.length && !h.events.includes(event)) continue;
    await enqueueJob(WEBHOOK_JOB, { webhookId: h.id, event, data, deliveryId: randomUUID().replace(/-/g, '') });
  }
});

// ---- Test and Simulate ----

const SAMPLE = {
  lead: '00000000-0000-4000-8000-000000000001',
  campaign: '00000000-0000-4000-8000-000000000002',
  inbox: '00000000-0000-4000-8000-000000000003',
  log: '00000000-0000-4000-8000-000000000004',
};
const aiSample = (classification: string, reply: string) => ({
  lead_id: SAMPLE.lead,
  lead_email: 'prospect@example.com',
  lead_name: 'Alice Long',
  campaign_id: SAMPLE.campaign,
  classification,
  reply_snippet: reply,
});

/** What each event carries, with made-up values (Quickly's _SAMPLE_PAYLOADS, plus the events it had none for). */
export const SAMPLE_PAYLOADS: Record<MailcrmEvent, Record<string, unknown>> = {
  'email.sent': {
    email_log_id: SAMPLE.log,
    lead_id: SAMPLE.lead,
    lead_email: 'prospect@example.com',
    campaign_id: SAMPLE.campaign,
    inbox_id: SAMPLE.inbox,
    inbox_email: 'outreach@example.com',
    subject: 'Quick question about your project',
    sequence_index: 0,
    message_id: '<test-msg-id@mail.example.com>',
    thread_id: '<test-msg-id@mail.example.com>',
  },
  'email.opened': { email_log_id: SAMPLE.log, lead_id: SAMPLE.lead, campaign_id: SAMPLE.campaign, ip_address: '203.0.113.1' },
  'email.clicked': {
    email_log_id: SAMPLE.log,
    lead_id: SAMPLE.lead,
    campaign_id: SAMPLE.campaign,
    original_url: 'https://yoursite.com/demo',
    ip_address: '203.0.113.1',
  },
  'email.bounced': {
    lead_id: SAMPLE.lead,
    lead_email: 'bad@nonexistent.com',
    campaign_id: SAMPLE.campaign,
    inbox_id: SAMPLE.inbox,
    error_type: 'bounce',
    error_message: '550 5.1.1 The email account that you tried to reach does not exist',
  },
  'lead.replied': {
    lead_email: 'prospect@example.com',
    lead_id: SAMPLE.lead,
    lead_name: 'Alice Long',
    campaign_id: SAMPLE.campaign,
    thread_id: '<test-msg-id@mail.example.com>',
    inbox_id: SAMPLE.inbox,
    inbox_email: 'outreach@example.com',
    message_id: '<test-reply@mail.example.com>',
  },
  'lead.interested': aiSample('interested', "Yes, I'd love to learn more about your product!"),
  'lead.not_interested': aiSample('not_interested', 'Thanks, but we are not looking for this right now.'),
  'lead.out_of_office': aiSample('out_of_office', 'I am out of the office until Monday with limited access to email.'),
  'lead.auto_reply': aiSample('auto_reply', 'Thank you for your message. Your ticket number is 48213.'),
  'lead.wrong_person': aiSample('wrong_person', "I don't handle this, please contact our purchasing team."),
  'lead.unsubscribed': { lead_id: SAMPLE.lead, lead_email: 'prospect@example.com', campaign_id: SAMPLE.campaign },
  'lead.status_changed': {
    lead_id: SAMPLE.lead,
    lead_email: 'prospect@example.com',
    campaign_id: SAMPLE.campaign,
    old_enrollment_status: 'active',
    new_enrollment_status: 'bounced',
    reason: '550 5.1.1 The email account that you tried to reach does not exist',
  },
  'lead.verification_changed': {
    lead_id: SAMPLE.lead,
    lead_email: 'prospect@example.com',
    old_verification_status: 'valid',
    new_verification_status: 'invalid',
    old_lead_status: 'active',
    new_lead_status: 'active',
  },
  daily_limit: { inbox_id: SAMPLE.inbox, inbox_email: 'outreach@example.com', date: '2026-01-15' },
  rate_limit: {
    inbox_id: SAMPLE.inbox,
    inbox_email: 'outreach@example.com',
    last_sent: '2026-01-15T10:25:00.000Z',
    now: '2026-01-15T10:27:00.000Z',
    wait_minutes: 5,
  },
  token_expired: {
    inbox_id: SAMPLE.inbox,
    inbox_email: 'outreach@example.com',
    provider: 'smtp',
    error_type: 'auth_failed',
    error: 'SMTP authentication failed: 535 Authentication failed',
  },
  'inbox.send_failing': {
    inbox_id: SAMPLE.inbox,
    inbox_email: 'outreach@example.com',
    provider: 'smtp',
    consecutive_failures: 3,
    last_send_error: 'Could not connect to the mail server',
  },
  'feature.error': {
    feature: 'ai_reply_classifier',
    label: 'Reply Interest Classifier',
    error: 'AuthenticationError: Error code: 401 - Incorrect API key provided',
  },
};

async function target(id: string): Promise<{ url: string; secret: string }> {
  const wh = await one<Pick<WebhookRow, 'url' | 'secret_sealed'>>('select url, secret_sealed from mailcrm_webhook where id = $1', [id]);
  if (!wh) throw Errors.notFound('Webhook not found');
  return { url: wh.url, secret: unsealSecret(wh.secret_sealed) };
}

const view = (r: PostResult) => ({ ok: r.ok, status: r.status, error: r.error, payloadPreview: r.payload });

/** Settings → Webhooks → Test: a `test` event, sent now, even to a webhook that is switched off. */
export async function testWebhook(id: string) {
  const r = await postWebhook(await target(id), 'test', { webhook_id: id, test: true, timestamp: new Date().toISOString() });
  return view(r);
}

/** Settings → Webhooks → Simulate event: that event's sample payload, marked `test: true`. */
export async function simulateWebhookEvent(id: string, event: string) {
  if (!(MAILCRM_EVENTS as readonly string[]).includes(event)) {
    throw Errors.validation(`Unknown event type: ${event}`, [{ field: 'event', message: 'unknown event' }]);
  }
  const t = await target(id);
  const data = { ...SAMPLE_PAYLOADS[event as MailcrmEvent], test: true, timestamp: new Date().toISOString() };
  return { event, ...view(await postWebhook(t, event, data)) };
}
