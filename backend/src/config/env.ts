import 'dotenv/config';
import { z } from 'zod';
import { parseCustomerDataKey } from '../lib/customer-crypto';
import { parseEnvMailboxes } from '../lib/mailcrm-mailbox-config';
import { DEFAULT_SMS_COUNTRY_CODES, DEFAULT_WHATSAPP_COUNTRY_CODES, parseCountryCodes } from '../lib/sms-country';

/**
 * Central, validated environment configuration. Fails fast on boot if a
 * required variable is missing or malformed.
 */
const boolish = (def: boolean) =>
  z.preprocess(
    (v) => (v === undefined ? def : v === true || v === 'true' || v === '1'),
    z.boolean(),
  );

/** A bare `VAR=` arrives as '' and would skip a plain .default(); treat it as unset. */
const blankAsUnset = <T extends z.ZodTypeAny>(inner: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), inner);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  APP_BASE_URL: z.string().url().default('http://localhost:8080'),
  PUBLIC_WEB_URL: z.string().url().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DEFAULT_TIMEZONE: z.string().default('Asia/Kolkata'),
  DEFAULT_CURRENCY: z.string().length(3).default('INR'),
  CORS_ALLOWED_ORIGINS: z.string().default(''),

  /** Postgres connection string — used by the runtime pool AND the migration CLI. */
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  /**
   * S3-compatible object storage (Railway Buckets). The bucket is private, so
   * reads go through GET /media/* which redirects to a short-lived signed URL.
   */
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().default('auto'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  /** Older Railway buckets need path-style URLs; newer ones use virtual-hosted style. */
  S3_FORCE_PATH_STYLE: boolish(false),
  /** Lifetime of a signed upload (PUT) URL, seconds. */
  S3_UPLOAD_URL_TTL: z.coerce.number().int().positive().default(600),
  /** Lifetime of a signed download (GET) URL that /media/* redirects to, seconds. */
  S3_DOWNLOAD_URL_TTL: z.coerce.number().int().positive().default(3_600),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL: z.coerce.number().int().positive().default(2_592_000),
  // Admin-panel access token lifetime (seconds); default 12h to match the previous session.
  JWT_ADMIN_TTL: z.coerce.number().int().positive().default(43_200),
  CUSTOMER_TOKEN_SECRET: z.string().min(16),
  TICKET_URL_HMAC_SECRET: z.string().min(16),
  PASSWORD_PEPPER: z.string().default(''),
  /**
   * Encrypts customer names and phones in the database (docs/customer-data-encryption.md): 32 random
   * bytes in base64, one key per environment. Unlike the secrets above it can never be replaced by a
   * new one: lose it and every customer's name and number is lost with it. Required, so that a server
   * without it can't quietly save customers in clear; only unit tests run blank (see the end).
   */
  ENCRYPTION_DATA_KEY: z
    .string()
    .trim()
    .default('')
    .refine((v) => v === '' || parseCustomerDataKey(v) !== null, { message: '32 random bytes in base64' }),

  // FREE_PLAN_CUSTOMER_LIMIT is gone (2026-10-28): no plan cuts the customer list any more. A
  // value still set in a deployment is simply ignored (z.object strips unknown keys).
  TICKET_ABANDON_HOURS: z.coerce.number().int().positive().default(4),
  BOOKING_SLOT_MINUTES: z.coerce.number().int().positive().default(30),

  OTP_ENABLED: boolish(false),
  PAYMENTS_ENABLED: boolish(false),
  SMS_ENABLED: boolish(false),
  /**
   * WhatsApp for the same three customer messages, to the numbers in WHATSAPP_COUNTRY_CODES
   * (docs/whatsapp-india.md). Works like SMS_ENABLED: off, the message is still recorded on its
   * `notification` row as channel 'whatsapp', but Meta is never called.
   */
  WHATSAPP_ENABLED: boolish(false),
  EMAIL_ENABLED: boolish(false),

  /**
   * Twilio SMS for the three customer texts (docs/sms-opt-in-a2p.md).
   * When SMS_ENABLED=true and these are set, smsSender POSTs to Twilio Messages.
   */
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM: z.string().default(''),
  /**
   * The Messaging Service the A2P campaign is linked to (MG…). When set, texts are sent with
   * MessagingServiceSid instead of From — Twilio's recommended way for 10DLC: Twilio picks the
   * sender from the service's Sender Pool and applies the service's settings (Advanced Opt-Out).
   * TWILIO_FROM is then unused. Blank keeps the old From-number path. The campaign's number must
   * still be in that Sender Pool, or the service has nothing to send from.
   */
  TWILIO_MESSAGING_SERVICE_SID: z
    .string()
    .trim()
    .refine((v) => v === '' || /^MG[0-9a-f]{32}$/i.test(v), {
      message: 'a Messaging Service SID (MG followed by 32 hex characters), or blank',
    })
    .default(''),
  /** Optional override: when set, ALL alert sends go here (never message real customers in test). */
  TWILIO_TEST_TO: z.string().default(''),
  /**
   * Trial accounts reject free-text Body (error 572006). When true, smsSender sends
   * Twilio's predefined template ids as Body instead of the real copy (still stored in DB).
   */
  TWILIO_TRIAL_MODE: boolish(false),
  /**
   * Calling codes that may receive a text, comma-separated ("1", "1,91"). Checked against the
   * number that actually receives it, so TWILIO_TEST_TO counts. Unset or blank means "1": the A2P
   * campaign covers US numbers only (lib/sms-country.ts). Blank is folded in here because a bare
   * `VAR=` arrives as '' and would skip a plain .default().
   */
  TWILIO_ALLOWED_COUNTRY_CODES: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? v : DEFAULT_SMS_COUNTRY_CODES.join(',')),
    z.string().refine((v) => parseCountryCodes(v) !== null, {
      message: 'comma-separated country calling codes, e.g. 1 or 1,91',
    }),
  ),

  /**
   * Meta WhatsApp Cloud API (docs/whatsapp-india.md). The token is a system user's permanent
   * token with whatsapp_business_messaging; the phone number id is the sender's id in WhatsApp
   * Manager (not the number itself). The base URL is overridable only so the smoke test can point
   * it at a local stub — never set it in a deployed environment.
   */
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().trim().default(''),
  WHATSAPP_API_BASE_URL: blankAsUnset(z.string().url().default('https://graph.facebook.com')),
  WHATSAPP_API_VERSION: blankAsUnset(
    z
      .string()
      .trim()
      .regex(/^v\d+\.\d+$/, 'a Graph API version such as v23.0')
      .default('v23.0'),
  ),
  /** The approved templates' names and language in WhatsApp Manager (same ids as the SMS by default). */
  WHATSAPP_TEMPLATE_LANGUAGE: blankAsUnset(z.string().trim().default('en')),
  WHATSAPP_TEMPLATE_BOOKING_CONFIRMED: blankAsUnset(z.string().trim().default('booking_cofirm')),
  WHATSAPP_TEMPLATE_APPOINTMENT_REMINDER: blankAsUnset(z.string().trim().default('reminder')),
  WHATSAPP_TEMPLATE_REVIEW_REQUEST: blankAsUnset(z.string().trim().default('review')),
  /**
   * Calling codes whose customers get WhatsApp instead of SMS, comma-separated. Unset or blank
   * means "91". Routing reads the customer's own number; the sender then checks the number that
   * actually receives it, so a WHATSAPP_TEST_TO must be listed too.
   */
  WHATSAPP_COUNTRY_CODES: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? v : DEFAULT_WHATSAPP_COUNTRY_CODES.join(',')),
    z.string().refine((v) => parseCountryCodes(v) !== null, {
      message: 'comma-separated country calling codes, e.g. 91',
    }),
  ),
  /** Optional override: when set, ALL WhatsApp sends go here (never message real customers in test). */
  WHATSAPP_TEST_TO: z.string().default(''),
  /** The Meta app's secret: signs every webhook POST (X-Hub-Signature-256). Blank ⇒ POSTs are refused. */
  WHATSAPP_APP_SECRET: z.string().default(''),
  /** Any string you choose; typed into Meta's webhook setup and echoed back on its GET handshake. */
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().default(''),
  /**
   * WhatsApp Messaging, the platform owner's templates to stores (docs/whatsapp-marketing.md). An
   * optional separate sender: the Phone number ID of a second number in the same WhatsApp Business
   * account, so marketing never weighs on the quality rating of the number customers' booking
   * messages come from. Blank ⇒ WHATSAPP_PHONE_NUMBER_ID. Same token, same webhook.
   */
  WHATSAPP_MARKETING_PHONE_NUMBER_ID: z.string().trim().default(''),
  /** The gap between two marketing sends, in ms (~1 message a second). Only the smoke test lowers it. */
  WHATSAPP_MARKETING_SEND_INTERVAL_MS: blankAsUnset(z.coerce.number().int().min(50).max(60_000).default(1000)),
  /**
   * WACRM Campaigns (docs/wacrm.md "Campaigns"): the most UNIQUE numbers our templates may reach in
   * a rolling 24 hours (WhatsApp Messaging, broadcasts, campaigns and the inbox together). A
   * campaign's batch that would pass it is held ("Send only N now" or wait), a batch going at its
   * own time sends only what fits, and it is the wizard's default batch size. Set it at or below the
   * sender's Meta messaging limit (WhatsApp Manager → the number → Messaging limit).
   */
  WHATSAPP_DAILY_CAP: blankAsUnset(z.coerce.number().int().min(1).max(1_000_000).default(250)),
  /**
   * WACRM's template manager (docs/wacrm.md): the WhatsApp Business ACCOUNT id (WhatsApp Manager →
   * Account tools, not the phone number id) whose templates it lists, creates, edits and deletes.
   * The token then also needs whatsapp_business_management. Blank ⇒ the manager is read-only.
   */
  WHATSAPP_WABA_ID: z.string().trim().default(''),
  /**
   * The Meta app's id. Only needed to create a template with an image, video or document header:
   * Meta's resumable upload (the header sample) is addressed to the app. Blank ⇒ text headers only.
   */
  WHATSAPP_APP_ID: z.string().trim().default(''),

  /**
   * Customer microsite chatbot (docs/customer-chatbot-v1.md). OFF by default: the widget is
   * hidden and the endpoint answers 404 until an operator turns it on. With the flag on but no
   * provider (or no key) it still answers — from the store's FAQs and public facts, with no
   * external call at all. A provider is an optional upgrade, never a requirement, and the free
   * tiers (Gemini, Groq) are the intended defaults; OpenAI is accepted but never assumed.
   */
  CHATBOT_ENABLED: boolish(false),
  CHATBOT_PROVIDER: z.enum(['none', 'gemini', 'groq', 'openai']).default('none'),
  /** Server-side only. Never mirrored into a NEXT_PUBLIC_* / EXPO_PUBLIC_* variable. */
  CHATBOT_API_KEY: z.string().default(''),
  /** Blank ⇒ the provider's free-tier default in integrations/chatbot.ts. */
  CHATBOT_MODEL: z.string().default(''),
  /** How many prior turns the client may send back; the bot itself stores nothing. */
  CHATBOT_MAX_HISTORY: z.coerce.number().int().min(0).max(20).default(8),
  CHATBOT_MAX_MESSAGE_CHARS: z.coerce.number().int().min(50).max(2000).default(500),
  /** A slow model must degrade to the FAQ answer, not hang the page. */
  CHATBOT_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),

  /**
   * Admin-panel "autofill store from a link" (docs/store-autofill-from-link.md). Its own flag and
   * key rather than CHATBOT_*: the help chat is a public, tiny-output feature with a FAQ fallback,
   * while this is an admin-only extraction that needs a bigger model and larger outputs, and
   * turning one on must not silently turn the other on. OFF by default; with it on but no key the
   * endpoint answers 503 — there is no key-free fallback for reading an arbitrary web page.
   * Groq only (OpenAI-compatible wire format). Server-side only, never a NEXT_PUBLIC_* variable.
   *
   * MailCRM's AI reply classifier uses this key and model too (owner, 2026-12-11; docs/mailcrm.md
   * §5D.1): it has no provider settings of its own. Its on switch is in MailCRM → Settings →
   * Features; AUTOFILL_ENABLED does not gate it, and it does not turn the autofill on.
   *
   * So does WACRM's AI auto-reply (client 2026-12-15; docs/wacrm.md §6a), the same way: its switch is
   * WACRM → Settings → Inbox, and AUTOFILL_ENABLED does not gate it. With no key it sends nothing.
   */
  AUTOFILL_ENABLED: boolish(false),
  AUTOFILL_API_KEY: z.string().default(''),
  AUTOFILL_MODEL: z.string().default('openai/gpt-oss-120b'),
  /** Page fetch is capped separately (10s in safe-fetch); this bounds the model call. */
  AUTOFILL_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),

  /**
   * Google AI Studio (Gemini), the fallback when Groq is limited (owner, 2026-12-15; docs/wacrm.md §6a,
   * docs/mailcrm.md §5D.1). WACRM's AI auto-reply and MailCRM's reply classifier ask Groq (AUTOFILL_*)
   * first; when Groq answers 429 (its free tier allows 100 requests a day), 5xx or times out, the same
   * request goes to Gemini, and Groq is skipped until the wait it named has passed (lib/ai-rest.ts).
   * Either key alone is enough. The store autofill stays on Groq only.
   *
   * Native generateContent endpoint, the key in the x-goog-api-key header (AI Studio's new "AQ." keys
   * are refused by the OpenAI-compatible one). A Flash-Lite model: the free tier gives Flash about 20
   * requests a day and Flash-Lite about 500 (developers' readings, Oct 2026; Google no longer publishes
   * them, see AI Studio → Rate limit). gemini-2.5-flash-lite is "no longer available to new users".
   * Free (unpaid) use may be read by Google to improve its products; a billing account makes it paid.
   */
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),

  /**
   * Admin-panel "autofill store from a business NAME" (docs/store-autofill-from-name.md). Shares the
   * AUTOFILL_ENABLED flag and the Groq AUTOFILL_* keys above (the category copy writer uses the same
   * model), but the data source is Google Places API (New), gated by its own key below. With the flag
   * on but no Google key the name endpoints answer 503 AUTOFILL_DISABLED — there is no key-free path
   * (the groq/compound web-search fallback is designed but not built; see the doc). Server-side only,
   * never a NEXT_PUBLIC_* variable, and the key travels in a header so pino never logs it.
   */
  GOOGLE_MAPS_API_KEY: z.string().default(''),
  /**
   * Soft daily cap on billable Google lookups (a "fill" = one Place Details call + photo downloads),
   * counted in process. A backstop against runaway cost; set a HARD quota in Google Cloud too. The
   * backend runs a single replica (CLAUDE.md §9), so an in-memory day counter is consistent; it
   * resets on deploy, which is acceptable for a soft cap.
   */
  AUTOFILL_DAILY_LIMIT: z.coerce.number().int().positive().default(30),
  /** Reserved for the (not-yet-built) no-Google-key web-search fallback. Groq's web-search model. */
  AUTOFILL_FALLBACK_MODEL: z.string().default('groq/compound'),

  /**
   * MailCRM (docs/mailcrm.md): the platform owner's cold-email CRM, sending through Zoho Mail only.
   * Always on: there is no switch, so every process that has this database runs MailCRM's jobs. For
   * a local run against a shared database set MAILCRM_TEST_TO, which diverts every send to one address.
   *
   * The mailboxes and their Zoho app passwords are declared HERE (MAILCRM_MAILBOXES, validated by
   * lib/mailcrm-mailbox-config.ts), read from env on every use and never stored. The panel can't add
   * a mailbox. Server-side only — never a NEXT_PUBLIC_* variable.
   */
  /** `development` shows the dev-only tools (validate queue, simulated opens, seconds in times). */
  MAILCRM_MODE: z.enum(['production', 'development']).default('production'),
  /** Divert EVERY real send to this one address, like WHATSAPP_TEST_TO. Blank = real recipients. */
  MAILCRM_TEST_TO: z.string().trim().default(''),
  MAILCRM_MAILBOXES: z.string().default(''),
  /**
   * Zoho Mail's servers for organisation (own-domain) accounts, shared by every mailbox. The domain
   * follows the Zoho data centre the account lives in: zoho.in (India, the default), zoho.com,
   * zoho.eu, zoho.com.au, zoho.jp, zohocloud.ca, zoho.sa. 465 = SSL, 587 = STARTTLS.
   */
  MAILCRM_SMTP_HOST: blankAsUnset(z.string().trim().default('smtppro.zoho.in')),
  MAILCRM_SMTP_PORT: blankAsUnset(z.coerce.number().int().min(1).max(65535).default(465)),
  /** Replies and bounces are read over IMAP (Zoho: Settings → Mail Accounts → IMAP Access on). Set blank = send only. */
  MAILCRM_IMAP_HOST: z.string().trim().default('imappro.zoho.in'),
  MAILCRM_IMAP_PORT: blankAsUnset(z.coerce.number().int().min(1).max(65535).default(993)),
  /** Public base for tracking links and unsubscribe pages. Blank ⇒ APP_BASE_URL. */
  MAILCRM_PUBLIC_BASE_URL: blankAsUnset(z.string().url().optional()),
  /** The admin panel's address, for the links in notification e-mails. Blank = e-mails without links. */
  MAILCRM_PANEL_URL: blankAsUnset(z.string().url().optional()),
  /**
   * The proxies allowed to tell MailCRM a client's address (comma-separated IPs or CIDRs). Opens,
   * clicks, known IPs and the public routes' rate limits then read CF-Connecting-IP, True-Client-IP,
   * X-Forwarded-For, X-Real-IP or Forwarded, on connections from these addresses only. Blank: the
   * address the whole API uses (`trust proxy 1`: what the one proxy in front saw). Set it when more
   * than one proxy sits in front, such as Cloudflare before the host (docs/mailcrm.md).
   */
  MAILCRM_TRUSTED_PROXIES: blankAsUnset(z.string().optional()),
  /** Tests only (the smoke test's local stand-in server): SMTP without TLS on a port other than 465/587. Never in a deployment. */
  MAILCRM_SMTP_ALLOW_PLAIN: boolish(false),
  /**
   * Email verification's Mailtester Ninja key (docs/mailcrm.md §5D.2). It comes from here, never from
   * Settings (owner, 2026-12-11), like the AI classifier's AUTOFILL_API_KEY: its settings
   * (`/settings/email-verification`, API-only since the panel stopped showing verification later that
   * day) only switch it on, after a passed test, and test it. Blank = it can't be switched on, and
   * leads are sent unverified.
   */
  MAILCRM_MAILTESTER_API_KEY: z.string().default(''),
  /** Overridable only so the smoke test can point it at a local stand-in: never set it in a deployment. */
  MAILCRM_MAILTESTER_URL: blankAsUnset(z.string().url().default('https://happy.mailtester.ninja/ninja')),

  OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(4),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  OTP_PEPPER: z.string().default(''),
}).superRefine((v, ctx) => {
  if (v.ENCRYPTION_DATA_KEY === '' && v.NODE_ENV !== 'test') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ENCRYPTION_DATA_KEY'],
      message: 'Required: the key of the database DATABASE_URL points at (docs/customer-data-encryption.md)',
    });
  }
  // A bad mailbox entry stops the boot here, not the first send hours later.
  const mailboxes = parseEnvMailboxes(v.MAILCRM_MAILBOXES);
  if (!mailboxes.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['MAILCRM_MAILBOXES'], message: mailboxes.error });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:\n', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

export const corsOrigins = env.CORS_ALLOWED_ORIGINS.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/** Validated above, so the parse cannot fail here; the fallback only satisfies the type. */
export const smsAllowedCountryCodes: readonly string[] =
  parseCountryCodes(env.TWILIO_ALLOWED_COUNTRY_CODES) ?? DEFAULT_SMS_COUNTRY_CODES;

/** Same: validated above. */
export const whatsappCountryCodes: readonly string[] =
  parseCountryCodes(env.WHATSAPP_COUNTRY_CODES) ?? DEFAULT_WHATSAPP_COUNTRY_CODES;

export const isProd = env.NODE_ENV === 'production';
