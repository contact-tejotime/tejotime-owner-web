import { env, whatsappCountryCodes } from '../config/env';
import { logger } from '../config/logger';
import { isSmsCountryAllowed } from '../lib/sms-country';

/**
 * WhatsApp provider seam (Meta WhatsApp Cloud API, docs/whatsapp-india.md). When
 * WHATSAPP_ENABLED=true and the token + phone number id are set, this POSTs one approved template
 * message to the Graph API. Off, it logs and sends nothing — the same contract as smsSender.
 *
 * Only countries in WHATSAPP_COUNTRY_CODES (default India) are ever messaged, checked here against
 * the number that actually receives it, so WHATSAPP_TEST_TO counts.
 *
 * Meta only says "accepted" here. Whether it reached the phone arrives later on the webhook
 * (modules/webhooks/whatsapp.service.ts), which moves the notification row to delivered / failed.
 *
 * Three callers share this ONE client (never add a second): the three customer messages
 * (`whatsappSender.send`, from sms-dispatch.ts), the platform owner's WhatsApp Messaging to stores
 * (`sendWhatsAppTemplate`, docs/whatsapp-marketing.md), and WACRM, the platform owner's inbox,
 * template manager and broadcasts (`sendWhatsAppMessage` and the rest below, docs/wacrm.md). Same
 * token, same guards, same webhook. Every request goes through `graphFetch`, so
 * WHATSAPP_API_BASE_URL (the smoke tests' stand-in for Meta) sees every call, and nothing here
 * ever throws.
 */
export interface WhatsAppSender {
  /** `template` is the SMS template id (lib/sms-copy.ts SMS_TEMPLATES); `params` fill {{1}}..{{n}}. */
  send(to: string, template: string, params: string[]): Promise<{ id: string | null; error?: string }>;
}

/** Our template ids → the names approved in WhatsApp Manager. */
function templateName(template: string): string | null {
  switch (template) {
    case 'booking_confirmed':
      return env.WHATSAPP_TEMPLATE_BOOKING_CONFIRMED;
    case 'appointment_reminder':
      return env.WHATSAPP_TEMPLATE_APPOINTMENT_REMINDER;
    case 'review_request':
      return env.WHATSAPP_TEMPLATE_REVIEW_REQUEST;
    default:
      return null;
  }
}

/** The names of the three customer templates: WACRM's template manager must never edit or delete them. */
export function customerTemplateNames(): string[] {
  return [
    env.WHATSAPP_TEMPLATE_BOOKING_CONFIRMED,
    env.WHATSAPP_TEMPLATE_APPOINTMENT_REMINDER,
    env.WHATSAPP_TEMPLATE_REVIEW_REQUEST,
  ].filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// The one HTTP path to the Graph API
// ---------------------------------------------------------------------------------------------

/** Meta's error envelope. `error_data.details` is the human part on WhatsApp errors. */
interface MetaErrorBody {
  error?: {
    code?: number;
    message?: string;
    error_subcode?: number;
    error_user_title?: string;
    error_user_msg?: string;
    error_data?: { details?: string };
    /** Meta's id for this failure: what its support asks for. */
    fbtrace_id?: string;
  };
}

/** What one Graph call came back with. Never an exception. */
type GraphResult<T> =
  | { ok: true; status: number; json: T }
  | {
      ok: false;
      status?: number;
      metaCode?: number;
      /** `error_data.details ?? message`: what WhatsApp Messaging has always stored. */
      metaMessage?: string;
      /** A short title for WACRM's failed-message tooltip. */
      metaTitle?: string;
      /** `fbtrace_id`, for a ticket with Meta's support. */
      metaTrace?: string;
      network?: true;
    };

/** Calls made while someone waits (an inbox send, a template save) give up after this. */
const INTERACTIVE_TIMEOUT_MS = 30_000;

function graphBase(): string {
  return env.WHATSAPP_API_BASE_URL.replace(/\/+$/, '');
}

function graphUrl(path: string, query?: Record<string, string | undefined>): string {
  const url = `${graphBase()}/${env.WHATSAPP_API_VERSION}/${path}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') params.set(k, v);
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

async function graphFetch<T>(
  path: string,
  opts: {
    method?: 'GET' | 'POST' | 'DELETE';
    query?: Record<string, string | undefined>;
    /** Sent as JSON. */
    json?: unknown;
    /** Sent as is (multipart form, raw bytes). */
    body?: RequestInit['body'];
    headers?: Record<string, string>;
    /** Resumable uploads' second step authenticates with `OAuth`, not `Bearer`. */
    scheme?: 'Bearer' | 'OAuth';
    timeoutMs?: number;
    /** For the log line only. */
    what: string;
  },
): Promise<GraphResult<T>> {
  const headers: Record<string, string> = {
    Authorization: `${opts.scheme ?? 'Bearer'} ${env.WHATSAPP_ACCESS_TOKEN}`,
    ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...opts.headers,
  };
  const init: RequestInit = { method: opts.method ?? 'GET', headers };
  if (opts.json !== undefined) init.body = JSON.stringify(opts.json);
  else if (opts.body !== undefined) init.body = opts.body;
  if (opts.timeoutMs) init.signal = AbortSignal.timeout(opts.timeoutMs);

  try {
    const res = await fetch(graphUrl(path, opts.query), init);
    const json = (await res.json().catch(() => null)) as (T & MetaErrorBody) | null;
    if (!res.ok || json?.error) {
      const e = json?.error;
      return {
        ok: false,
        status: res.status,
        metaCode: e?.code,
        metaMessage: e?.error_data?.details ?? e?.message,
        metaTitle: e?.error_user_title ?? e?.message,
        metaTrace: e?.fbtrace_id,
      };
    }
    return { ok: true, status: res.status, json: (json ?? {}) as T };
  } catch (err) {
    logger.error({ err, what: opts.what }, 'WhatsApp request threw');
    return { ok: false, network: true };
  }
}

/** What one POST to /messages came back with. */
type PostOutcome =
  | { ok: true; id: string }
  | { ok: false; metaCode?: number; metaMessage?: string; metaTitle?: string; network?: true };

/**
 * POSTs one message to `{phoneNumberId}/messages`. `message` is everything after the recipient
 * (`type` plus its object, and an optional `context`). Never throws.
 */
async function postMessage(
  phoneNumberId: string,
  recipient: string,
  message: Record<string, unknown>,
  what: string,
  timeoutMs?: number,
): Promise<PostOutcome> {
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    // Meta takes the number as digits only; the country check before this already proved the "+".
    to: recipient.trim().replace(/^\+/, ''),
    ...message,
  };
  const result = await graphFetch<{ messages?: { id?: string }[] }>(`${encodeURIComponent(phoneNumberId)}/messages`, {
    method: 'POST',
    json: payload,
    what,
    timeoutMs,
  });
  const messageId = result.ok ? (result.json.messages?.[0]?.id ?? null) : null;
  if (!result.ok || !messageId) {
    if (!result.ok && result.network) return { ok: false, network: true };
    // `phone`, not `to`, so the logger's redaction covers the number; `metaCode`, because `*.code`
    // is redacted too and would hide Meta's reason.
    logger.error(
      {
        status: result.status,
        metaCode: result.ok ? undefined : result.metaCode,
        error: result.ok ? 'no message id' : result.metaMessage,
        phone: recipient,
        what,
      },
      'WhatsApp send failed',
    );
    return result.ok
      ? { ok: false }
      : { ok: false, metaCode: result.metaCode, metaMessage: result.metaMessage, metaTitle: result.metaTitle };
  }
  logger.info({ id: messageId, phone: recipient, what }, 'WhatsApp message sent');
  return { ok: true, id: messageId };
}

/** POSTs one template message. Never throws. The payload is the one the customer path always sent. */
function postTemplate(
  phoneNumberId: string,
  recipient: string,
  template: { name: string; language: string; components: unknown[] },
): Promise<PostOutcome> {
  return postMessage(
    phoneNumberId,
    recipient,
    {
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        components: template.components,
      },
    },
    template.name,
  );
}

// ---------------------------------------------------------------------------------------------
// Customer messages
// ---------------------------------------------------------------------------------------------

export const whatsappSender: WhatsAppSender = {
  async send(to, template, params) {
    if (!env.WHATSAPP_ENABLED) {
      logger.debug({ phone: to, template, params }, '[whatsapp deferred]');
      return { id: null };
    }

    const token = env.WHATSAPP_ACCESS_TOKEN;
    const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
    if (!token || !phoneNumberId) {
      logger.warn('WHATSAPP_ENABLED=true but WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID is blank');
      return { id: null };
    }

    const name = templateName(template);
    if (!name) {
      logger.warn({ template }, 'WhatsApp send skipped: no approved template for this message');
      return { id: null, error: 'unknown_template' };
    }

    const recipient = env.WHATSAPP_TEST_TO || to;
    if (!recipient) {
      logger.warn({ template }, 'WhatsApp send skipped: no recipient');
      return { id: null };
    }
    if (!isSmsCountryAllowed(recipient, whatsappCountryCodes)) {
      logger.warn(
        { phone: recipient, template, allowed: whatsappCountryCodes },
        'WhatsApp skipped: country not allowed (WHATSAPP_COUNTRY_CODES)',
      );
      return { id: null, error: 'country_not_allowed' };
    }

    const outcome = await postTemplate(phoneNumberId, recipient, {
      name,
      language: env.WHATSAPP_TEMPLATE_LANGUAGE,
      components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
    });
    if (outcome.ok) return { id: outcome.id };
    // A thrown request leaves no reason on the row, exactly as before.
    if (outcome.network) return { id: null };
    // Meta's code on the row (131030 recipient not allowed, 132001 template missing, …) says why.
    return { id: null, error: outcome.metaCode ? `meta_${outcome.metaCode}` : undefined };
  },
};

// ---------------------------------------------------------------------------------------------
// The marketing sender: WhatsApp Messaging and WACRM
// ---------------------------------------------------------------------------------------------

/** The sender number for WhatsApp Messaging and WACRM: its own when configured, else the customers' one. */
export function marketingPhoneNumberId(): string {
  return env.WHATSAPP_MARKETING_PHONE_NUMBER_ID || env.WHATSAPP_PHONE_NUMBER_ID;
}

/**
 * Whether a marketing send could reach Meta at all: the credentials, and nothing else.
 *
 * Deliberately NOT gated by WHATSAPP_ENABLED (client, 2026-12-01). That flag switches the
 * automatic CUSTOMER messages (booking confirmation, reminder, review request), which fire on their
 * own from bookings and checkouts. WhatsApp Messaging only ever sends when the platform owner
 * presses Send in the admin panel, so it needs no second switch; it can be tried while customer
 * messages stay off. WHATSAPP_TEST_TO and WHATSAPP_COUNTRY_CODES still apply. WACRM follows the
 * same rule for the same reason.
 */
export function marketingSendingReady(): boolean {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN) && Boolean(marketingPhoneNumberId());
}

/** The digits every marketing send is diverted to (WHATSAPP_TEST_TO), or null for real sends. */
export function marketingTestTo(): string | null {
  return env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null;
}

export interface TemplateSendResult {
  id: string | null;
  /**
   * Why there is no id:
   *   disabled             the token or phone number id is blank (WHATSAPP_ENABLED plays no part)
   *   country_not_allowed  the receiving number is outside WHATSAPP_COUNTRY_CODES
   *   network              the request threw (it may still have reached Meta)
   *   <digits>             Meta's own error code
   *   unknown              Meta refused without a code
   */
  errorCode?: string;
  errorMessage?: string;
}

/** A WACRM send's result: TemplateSendResult plus Meta's short title, for the failed-message tooltip. */
export interface WhatsAppSendResult extends TemplateSendResult {
  errorTitle?: string;
}

/**
 * The guards every marketing send passes, in this order: credentials, WHATSAPP_TEST_TO diversion,
 * then the country list on the number that actually receives it.
 */
function marketingRecipient(to: string): { ok: true; recipient: string } | { ok: false; result: TemplateSendResult } {
  if (!marketingSendingReady()) return { ok: false, result: { id: null, errorCode: 'disabled' } };
  const digits = (env.WHATSAPP_TEST_TO || to).replace(/\D/g, '');
  const recipient = digits ? `+${digits}` : '';
  if (!recipient || !isSmsCountryAllowed(recipient, whatsappCountryCodes)) {
    return { ok: false, result: { id: null, errorCode: 'country_not_allowed' } };
  }
  return { ok: true, recipient };
}

/**
 * Sends one approved template with ready-made components (lib/whatsapp-marketing-render.ts) from
 * the marketing sender number. The customer messages' guards except their on/off flag: the
 * credentials, WHATSAPP_TEST_TO and the country list (checked on the number that receives it).
 */
export async function sendWhatsAppTemplate(input: {
  to: string;
  name: string;
  language: string;
  components: unknown[];
}): Promise<TemplateSendResult> {
  const guard = marketingRecipient(input.to);
  if (!guard.ok) {
    if (guard.result.errorCode === 'disabled') logger.debug({ phone: input.to, template: input.name }, '[whatsapp marketing deferred]');
    else logger.warn({ phone: env.WHATSAPP_TEST_TO || input.to, template: input.name }, 'WhatsApp marketing skipped: country not allowed');
    return guard.result;
  }
  const outcome = await postTemplate(marketingPhoneNumberId(), guard.recipient, input);
  if (outcome.ok) return { id: outcome.id };
  if (outcome.network) return { id: null, errorCode: 'network' };
  return {
    id: null,
    errorCode: outcome.metaCode !== undefined ? String(outcome.metaCode) : 'unknown',
    errorMessage: outcome.metaMessage?.slice(0, 500),
  };
}

/** One WACRM inbox message, as Meta takes it. Validation (lengths, counts) is the caller's. */
export type OutboundMessage =
  | { type: 'text'; text: string }
  | {
      type: 'image' | 'video' | 'audio' | 'document';
      /** A link Meta fetches (a signed S3 URL), or the id of media already uploaded to Meta. */
      link?: string;
      mediaId?: string;
      caption?: string;
      filename?: string;
    }
  | { type: 'template'; name: string; language: string; components: unknown[] }
  /** The ready `interactive` object (lib/wacrm-interactive.ts builds and validates it). */
  | { type: 'interactive'; interactive: Record<string, unknown> }
  /** An empty emoji removes the reaction. */
  | { type: 'reaction'; messageId: string; emoji: string };

/**
 * Everything after the recipient, for one OutboundMessage: the body the CRM's meta-api.ts sent.
 * Audio takes no caption; only a document takes a filename. A reaction cannot quote a message.
 */
export function buildMessageBody(message: OutboundMessage, contextMessageId?: string): Record<string, unknown> {
  let body: Record<string, unknown>;
  switch (message.type) {
    case 'text':
      body = { type: 'text', text: { body: message.text } };
      break;
    case 'template':
      body = {
        type: 'template',
        template: { name: message.name, language: { code: message.language }, components: message.components },
      };
      break;
    case 'interactive':
      body = { type: 'interactive', interactive: message.interactive };
      break;
    case 'reaction':
      return { type: 'reaction', reaction: { message_id: message.messageId, emoji: message.emoji } };
    default: {
      const media: Record<string, unknown> = message.mediaId ? { id: message.mediaId } : { link: message.link };
      if (message.caption && message.type !== 'audio') media.caption = message.caption;
      if (message.type === 'document' && message.filename) media.filename = message.filename;
      body = { type: message.type, [message.type]: media };
    }
  }
  if (contextMessageId) body.context = { message_id: contextMessageId };
  return body;
}

/**
 * Sends one WACRM message from the marketing sender, under sendWhatsAppTemplate's guards.
 * Unlike the background worker, an inbox send has someone waiting, so it gives up after 30 s.
 */
export async function sendWhatsAppMessage(
  to: string,
  message: OutboundMessage,
  opts: { contextMessageId?: string } = {},
): Promise<WhatsAppSendResult> {
  const guard = marketingRecipient(to);
  if (!guard.ok) return guard.result;
  const what = message.type === 'template' ? `template:${message.name}` : `wacrm:${message.type}`;
  const outcome = await postMessage(
    marketingPhoneNumberId(),
    guard.recipient,
    buildMessageBody(message, opts.contextMessageId),
    what,
    INTERACTIVE_TIMEOUT_MS,
  );
  if (outcome.ok) return { id: outcome.id };
  if (outcome.network) return { id: null, errorCode: 'network' };
  return {
    id: null,
    errorCode: outcome.metaCode !== undefined ? String(outcome.metaCode) : 'unknown',
    errorMessage: outcome.metaMessage?.slice(0, 500),
    errorTitle: outcome.metaTitle?.slice(0, 200),
  };
}

/**
 * Marks an inbound message read (blue ticks), optionally with the "typing…" indicator, which Meta
 * shows for up to 25 s or until the reply lands. Best effort: false on any failure.
 */
export async function markWhatsAppRead(messageId: string, opts: { typing?: boolean } = {}): Promise<boolean> {
  if (!marketingSendingReady() || !messageId) return false;
  const result = await graphFetch(`${encodeURIComponent(marketingPhoneNumberId())}/messages`, {
    method: 'POST',
    json: {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
      ...(opts.typing ? { typing_indicator: { type: 'text' } } : {}),
    },
    what: 'mark_read',
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  });
  return result.ok;
}

// ---------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------

export type MediaFailure = {
  ok: false;
  reason: 'disabled' | 'not_found' | 'too_large' | 'refused' | 'network';
  message?: string;
  /** For a refusal: Meta's HTTP status, error code and `fbtrace_id`. */
  status?: number;
  metaCode?: number;
  trace?: string;
};

/**
 * Uploads bytes to Meta and returns a media id usable in any message for ~30 days. Broadcasts use
 * this for header media: a batch can outlive a signed S3 link, never a Meta media id.
 *
 * A refusal is logged with Meta's code and trace id. Nothing was logged before, so on 2026-12-14,
 * when Meta answered every upload from our number with HTTP 500 #131000 "Something went wrong", the
 * server's logs showed nothing at all.
 */
export async function uploadWhatsAppMedia(input: {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}): Promise<{ ok: true; id: string } | MediaFailure> {
  if (!marketingSendingReady()) return { ok: false, reason: 'disabled' };
  const form = new FormData();
  form.set('messaging_product', 'whatsapp');
  form.set('type', input.mimeType);
  form.set('file', new Blob([input.bytes], { type: input.mimeType }), input.filename);
  const result = await graphFetch<{ id?: string }>(`${encodeURIComponent(marketingPhoneNumberId())}/media`, {
    method: 'POST',
    body: form,
    what: 'media_upload',
    timeoutMs: 120_000,
  });
  if (result.ok && result.json.id) return { ok: true, id: result.json.id };
  if (!result.ok && result.network) return { ok: false, reason: 'network' };
  const failure: MediaFailure = result.ok
    ? { ok: false, reason: 'refused', message: 'no media id', status: result.status }
    : { ok: false, reason: 'refused', message: result.metaMessage, status: result.status, metaCode: result.metaCode, trace: result.metaTrace };
  // `metaCode`, not `code`: the logger redacts `*.code`.
  logger.error(
    {
      status: failure.status,
      metaCode: failure.metaCode,
      error: failure.message,
      fbtraceId: failure.trace,
      mimeType: input.mimeType,
      bytes: input.bytes.byteLength,
      what: 'media_upload',
    },
    'WhatsApp media upload failed',
  );
  return failure;
}

/** Resolves an inbound media id to Meta's short-lived, authenticated download URL. */
export async function getWhatsAppMediaInfo(
  mediaId: string,
): Promise<{ ok: true; url: string; mimeType: string; fileSize: number | null } | MediaFailure> {
  if (!env.WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'disabled' };
  const result = await graphFetch<{ url?: string; mime_type?: string; file_size?: number | string }>(
    encodeURIComponent(mediaId),
    { what: 'media_info', timeoutMs: INTERACTIVE_TIMEOUT_MS },
  );
  if (!result.ok) {
    if (result.network) return { ok: false, reason: 'network' };
    return { ok: false, reason: result.status === 404 || result.metaCode === 100 ? 'not_found' : 'refused', message: result.metaMessage };
  }
  if (!result.json.url) return { ok: false, reason: 'not_found' };
  // Meta documents file_size as a number but has been seen sending a numeric string.
  const size = Number(result.json.file_size);
  return {
    ok: true,
    url: result.json.url,
    mimeType: result.json.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  };
}

/**
 * Only Meta's own hosts (and the configured stand-in) ever receive our token: a media URL comes
 * from Meta's response, but a bearer token must never follow a URL to anywhere else.
 */
function isMetaMediaUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.host === new URL(graphBase()).host) return true;
  if (url.protocol !== 'https:') return false;
  return ['.fbsbx.com', '.facebook.com', '.whatsapp.net', '.fbcdn.net'].some((suffix) => url.hostname.endsWith(suffix));
}

/** Downloads the bytes behind a getWhatsAppMediaInfo URL, refusing anything over `maxBytes`. */
export async function downloadWhatsAppMedia(
  url: string,
  maxBytes: number,
): Promise<{ ok: true; bytes: Buffer; contentType: string } | MediaFailure> {
  if (!env.WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'disabled' };
  if (!isMetaMediaUrl(url)) {
    logger.warn({ host: (() => { try { return new URL(url).host; } catch { return 'invalid'; } })() }, 'WhatsApp media URL is not a Meta host; not fetched');
    return { ok: false, reason: 'refused' };
  }
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok || !res.body) return { ok: false, reason: res.status === 404 ? 'not_found' : 'refused' };
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body.cancel().catch(() => undefined);
      return { ok: false, reason: 'too_large' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(Buffer.from(value));
    }
    return { ok: true, bytes: Buffer.concat(chunks), contentType: res.headers.get('content-type') || 'application/octet-stream' };
  } catch (err) {
    logger.error({ err }, 'WhatsApp media download threw');
    return { ok: false, reason: 'network' };
  }
}

// ---------------------------------------------------------------------------------------------
// The sender number's health (WACRM's dashboard chip and Settings → Overview)
// ---------------------------------------------------------------------------------------------

export interface WhatsAppPhoneHealth {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  whatsapp_business_manager_messaging_limit?: string;
}

/** The marketing sender's quality rating and messaging limit. The limit is optional on Meta's side. */
export async function whatsappPhoneHealth(): Promise<
  { ok: true; health: WhatsAppPhoneHealth } | { ok: false; reason: 'disabled' | 'network' | 'refused'; message?: string }
> {
  if (!marketingSendingReady()) return { ok: false, reason: 'disabled' };
  const id = encodeURIComponent(marketingPhoneNumberId());
  const [main, limit] = await Promise.all([
    graphFetch<WhatsAppPhoneHealth>(id, {
      query: { fields: 'id,display_phone_number,verified_name,quality_rating' },
      what: 'phone_health',
      timeoutMs: INTERACTIVE_TIMEOUT_MS,
    }),
    // A separate call: some accounts refuse this field, and that must not sink the whole check.
    graphFetch<Pick<WhatsAppPhoneHealth, 'whatsapp_business_manager_messaging_limit'>>(id, {
      query: { fields: 'whatsapp_business_manager_messaging_limit' },
      what: 'phone_limit',
      timeoutMs: INTERACTIVE_TIMEOUT_MS,
    }),
  ]);
  if (!main.ok) return { ok: false, reason: main.network ? 'network' : 'refused', message: main.metaMessage };
  const health: WhatsAppPhoneHealth = { ...main.json };
  if (limit.ok && limit.json.whatsapp_business_manager_messaging_limit) {
    health.whatsapp_business_manager_messaging_limit = limit.json.whatsapp_business_manager_messaging_limit;
  }
  return { ok: true, health };
}

// ---------------------------------------------------------------------------------------------
// Template management (WACRM Settings → Templates). Needs WHATSAPP_WABA_ID.
// ---------------------------------------------------------------------------------------------

/** One template as Meta lists it. */
export interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category?: string;
  quality_score?: { score?: string } | null;
  rejected_reason?: string;
  components?: Array<Record<string, unknown> & { type: string }>;
}

export type TemplateApiFailure = {
  ok: false;
  reason: 'no_waba' | 'no_app_id' | 'disabled' | 'network' | 'refused';
  metaCode?: number;
  message?: string;
};

function templateFailure(result: { network?: true; metaCode?: number; metaMessage?: string }): TemplateApiFailure {
  if (result.network) return { ok: false, reason: 'network' };
  return { ok: false, reason: 'refused', metaCode: result.metaCode, message: result.metaMessage };
}

/** Whether the template manager can talk to Meta: the token and the WhatsApp Business account id. */
export function whatsappTemplatesReady(): boolean {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN) && Boolean(env.WHATSAPP_WABA_ID);
}

function templatesGuard(): TemplateApiFailure | null {
  if (!env.WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'disabled' };
  if (!env.WHATSAPP_WABA_ID) return { ok: false, reason: 'no_waba' };
  return null;
}

/** What the list and the single read ask Meta for, so a template reads the same either way. */
const TEMPLATE_READ_FIELDS = 'id,name,language,status,category,components,quality_score,rejected_reason';

/**
 * One template by its Meta id. Meta's template webhook carries only the name, language and status,
 * so this is how its text arrives without a full sync (2026-12-17).
 */
export async function getWhatsAppTemplate(
  metaTemplateId: string,
): Promise<{ ok: true; template: MetaTemplate } | TemplateApiFailure> {
  const guard = templatesGuard();
  if (guard) return guard;
  const result = await graphFetch<MetaTemplate>(encodeURIComponent(metaTemplateId), {
    query: { fields: TEMPLATE_READ_FIELDS },
    what: `template_read:${metaTemplateId}`,
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  });
  if (!result.ok) return templateFailure(result);
  if (!result.json.id || !result.json.name || !result.json.language) {
    return { ok: false, reason: 'refused', message: 'Meta returned no template' };
  }
  return { ok: true, template: result.json };
}

/**
 * Every template on the account, following Meta's paging (100 a page, at most 20 pages).
 * `truncated` says Meta had more than 2,000.
 */
export async function listWhatsAppTemplates(): Promise<
  { ok: true; templates: MetaTemplate[]; truncated: boolean } | TemplateApiFailure
> {
  const guard = templatesGuard();
  if (guard) return guard;
  const templates: MetaTemplate[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await graphFetch<{ data?: MetaTemplate[]; paging?: { next?: string; cursors?: { after?: string } } }>(
      `${encodeURIComponent(env.WHATSAPP_WABA_ID)}/message_templates`,
      {
        query: {
          limit: '100',
          fields: TEMPLATE_READ_FIELDS,
          after,
        },
        what: 'template_list',
        timeoutMs: INTERACTIVE_TIMEOUT_MS,
      },
    );
    if (!result.ok) return templateFailure(result);
    templates.push(...(result.json.data ?? []));
    // Meta's `paging.next` is an absolute URL; following the cursor instead keeps every request
    // on graphFetch (and so on the configured base URL).
    after = result.json.paging?.next ? result.json.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return { ok: true, templates, truncated: Boolean(after) };
}

/** Submits a new template for Meta's review. `payload` is lib/wacrm-template-components.ts's output. */
export async function createWhatsAppTemplate(payload: {
  name: string;
  language: string;
  category: string;
  components: unknown[];
}): Promise<{ ok: true; id: string; status: string; category?: string } | TemplateApiFailure> {
  const guard = templatesGuard();
  if (guard) return guard;
  const result = await graphFetch<{ id?: string; status?: string; category?: string }>(
    `${encodeURIComponent(env.WHATSAPP_WABA_ID)}/message_templates`,
    { method: 'POST', json: payload, what: `template_create:${payload.name}`, timeoutMs: INTERACTIVE_TIMEOUT_MS },
  );
  if (!result.ok) return templateFailure(result);
  if (!result.json.id) return { ok: false, reason: 'refused', message: 'Meta returned no template id' };
  return { ok: true, id: result.json.id, status: result.json.status ?? 'PENDING', category: result.json.category };
}

/** Edits a template Meta already has (it goes back to review). The name and language cannot change. */
export async function editWhatsAppTemplate(
  metaTemplateId: string,
  payload: { components: unknown[]; category?: string },
): Promise<{ ok: true } | TemplateApiFailure> {
  if (!env.WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'disabled' };
  const result = await graphFetch<{ success?: boolean }>(encodeURIComponent(metaTemplateId), {
    method: 'POST',
    json: payload,
    what: 'template_edit',
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  });
  if (!result.ok) return templateFailure(result);
  return { ok: true };
}

/**
 * Deletes a template on Meta. With `metaTemplateId`, only that language; without, every language
 * of the name. Already gone counts as done.
 */
export async function deleteWhatsAppTemplate(input: {
  name: string;
  metaTemplateId?: string | null;
}): Promise<{ ok: true } | TemplateApiFailure> {
  const guard = templatesGuard();
  if (guard) return guard;
  const result = await graphFetch<{ success?: boolean }>(`${encodeURIComponent(env.WHATSAPP_WABA_ID)}/message_templates`, {
    method: 'DELETE',
    query: { name: input.name, hsm_id: input.metaTemplateId ?? undefined },
    what: `template_delete:${input.name}`,
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  });
  if (result.ok) return { ok: true };
  // 404, or Meta's "does not exist" (code 100 with subcode 2593002 in practice): nothing to delete.
  if (!result.network && (result.status === 404 || /does not exist|not found/i.test(result.metaMessage ?? ''))) {
    return { ok: true };
  }
  return templateFailure(result);
}

/**
 * Uploads a sample image/video/document for a template header through Meta's resumable upload
 * API and returns the handle the template's `example.header_handle` needs. Needs WHATSAPP_APP_ID.
 */
export async function uploadWhatsAppTemplateSample(input: {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}): Promise<{ ok: true; handle: string } | TemplateApiFailure> {
  if (!env.WHATSAPP_ACCESS_TOKEN) return { ok: false, reason: 'disabled' };
  if (!env.WHATSAPP_APP_ID) return { ok: false, reason: 'no_app_id' };
  const start = await graphFetch<{ id?: string }>(`${encodeURIComponent(env.WHATSAPP_APP_ID)}/uploads`, {
    method: 'POST',
    query: { file_name: input.fileName, file_length: String(input.bytes.byteLength), file_type: input.mimeType },
    what: 'template_upload_start',
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  });
  if (!start.ok) return templateFailure(start);
  if (!start.json.id) return { ok: false, reason: 'refused', message: 'Meta returned no upload session' };
  // The session id ("upload:…?sig=…") is a path Meta built: used as is, never re-encoded.
  const upload = await graphFetch<{ h?: string }>(start.json.id, {
    method: 'POST',
    scheme: 'OAuth',
    headers: { file_offset: '0' },
    body: input.bytes,
    what: 'template_upload',
    timeoutMs: 120_000,
  });
  if (!upload.ok) return templateFailure(upload);
  if (!upload.json.h) return { ok: false, reason: 'refused', message: 'Meta returned no file handle' };
  return { ok: true, handle: upload.json.h };
}
