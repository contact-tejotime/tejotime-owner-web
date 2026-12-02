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
 * Two callers share this one client: the three customer messages (`whatsappSender.send`, from
 * sms-dispatch.ts) and the platform owner's WhatsApp Messaging to stores
 * (`sendWhatsAppTemplate`, docs/whatsapp-marketing.md). Same token, same guards, same webhook.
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

/** What one POST to /messages came back with. */
type PostOutcome =
  | { ok: true; id: string }
  | { ok: false; metaCode?: number; metaMessage?: string; network?: true };

/** POSTs one template message. Never throws. */
async function postTemplate(
  phoneNumberId: string,
  recipient: string,
  template: { name: string; language: string; components: unknown[] },
): Promise<PostOutcome> {
  const base = env.WHATSAPP_API_BASE_URL.replace(/\/+$/, '');
  const url = `${base}/${env.WHATSAPP_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    // Meta takes the number as digits only; the country check before this already proved the "+".
    to: recipient.trim().replace(/^\+/, ''),
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.language },
      components: template.components,
    },
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => null)) as {
      messages?: { id?: string }[];
      error?: { code?: number; message?: string; error_subcode?: number; error_data?: { details?: string } };
    } | null;
    const messageId = json?.messages?.[0]?.id ?? null;
    if (!res.ok || !messageId) {
      logger.error(
        { status: res.status, code: json?.error?.code, error: json?.error?.message ?? json, to: recipient, template: template.name },
        'WhatsApp send failed',
      );
      return {
        ok: false,
        metaCode: json?.error?.code,
        metaMessage: json?.error?.error_data?.details ?? json?.error?.message,
      };
    }
    logger.info({ id: messageId, to: recipient, template: template.name }, 'WhatsApp message sent');
    return { ok: true, id: messageId };
  } catch (err) {
    logger.error({ err, to: recipient, template: template.name }, 'WhatsApp request threw');
    return { ok: false, network: true };
  }
}

export const whatsappSender: WhatsAppSender = {
  async send(to, template, params) {
    if (!env.WHATSAPP_ENABLED) {
      logger.debug({ to, template, params }, '[whatsapp deferred]');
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
        { to: recipient, template, allowed: whatsappCountryCodes },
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

/** The sender number for WhatsApp Messaging: its own when configured, else the customers' one. */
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
 * messages stay off. WHATSAPP_TEST_TO and WHATSAPP_COUNTRY_CODES still apply.
 */
export function marketingSendingReady(): boolean {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN) && Boolean(marketingPhoneNumberId());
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
  if (!marketingSendingReady()) {
    logger.debug({ to: input.to, template: input.name }, '[whatsapp marketing deferred]');
    return { id: null, errorCode: 'disabled' };
  }
  const digits = (env.WHATSAPP_TEST_TO || input.to).replace(/\D/g, '');
  const recipient = digits ? `+${digits}` : '';
  if (!recipient || !isSmsCountryAllowed(recipient, whatsappCountryCodes)) {
    logger.warn({ to: recipient, template: input.name }, 'WhatsApp marketing skipped: country not allowed');
    return { id: null, errorCode: 'country_not_allowed' };
  }
  const outcome = await postTemplate(marketingPhoneNumberId(), recipient, input);
  if (outcome.ok) return { id: outcome.id };
  if (outcome.network) return { id: null, errorCode: 'network' };
  return {
    id: null,
    errorCode: outcome.metaCode !== undefined ? String(outcome.metaCode) : 'unknown',
    errorMessage: outcome.metaMessage?.slice(0, 500),
  };
}
