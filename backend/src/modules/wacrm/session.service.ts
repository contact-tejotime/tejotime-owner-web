import { env } from '../../config/env';
import { many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import {
  marketingSendingReady,
  marketingTestTo,
  whatsappPhoneHealth,
  whatsappTemplatesReady,
} from '../../integrations/whatsapp';
import { wacrmAi } from '../../integrations/wacrm-ai';
import { createTtlCache } from '../../lib/ttl-cache';
import { parseMessagingLimit, parseQualityRating, type PhoneHealth } from '../../lib/wacrm-phone-health';

/**
 * WACRM's "who am I" and account-level reads (docs/wacrm.md). The CRM was multi-account with
 * invitations and four roles; here there is one account, TejoTime, and every user is an OWNER
 * admin (requireOwner sits in front of the whole router). The admin panel's WacrmAuthProvider turns
 * `/me` into the CRM's own auth context, so its role checks (useCan, RequireRole) work unchanged.
 */

/** The single CRM "account". A constant id: the UI keys some local state by it. */
export const WACRM_ACCOUNT_ID = '00000000-0000-4000-8000-00000000c7a1';
const WACRM_ACCOUNT_NAME = 'TejoTime';

export interface WacrmSettings {
  default_currency: string;
  reply_target_minutes: number;
  /** The AI auto-reply (auto-reply.service.ts): a store that writes in is judged, and answered when it asks. */
  auto_reply_enabled: boolean;
  /**
   * Retired 2026-12-15 (0061): the fixed text the auto-reply sent before the AI. Still stored and
   * returned, so a panel tab opened before the deploy saves without a 400; nothing reads it.
   */
  auto_reply_text: string;
  /** Minutes to wait for a person before the AI answers; 0 = right after the store's message. */
  auto_reply_delay_minutes: number;
  /** Read-only: AUTOFILL_API_KEY (Groq) or GEMINI_API_KEY (Google AI) is set, so the AI can be asked. Without both nothing is sent. */
  auto_reply_ai_ready: boolean;
}

export type WacrmSettingsPatch = Partial<Omit<WacrmSettings, 'auto_reply_ai_ready'>>;

const SETTINGS_COLUMNS = 'default_currency, reply_target_minutes, auto_reply_enabled, auto_reply_text, auto_reply_delay_minutes';

type StoredSettings = Omit<WacrmSettings, 'auto_reply_ai_ready'>;
const withAiState = (row: StoredSettings): WacrmSettings => ({ ...row, auto_reply_ai_ready: wacrmAi.configured });

/** Plain words for switching the AI auto-reply on while the backend has no key for it. */
export const AI_NOT_CONFIGURED_MESSAGE =
  'The AI auto-reply needs AUTOFILL_API_KEY (the Groq key) or GEMINI_API_KEY (the Google AI key) in the backend env. Set one and restart the backend, then switch it on.';

export async function getSettings(): Promise<WacrmSettings> {
  const row = await one<StoredSettings>(`select ${SETTINGS_COLUMNS} from wacrm_settings where id`);
  // The migration seeds the row; this only guards a database migrated by hand.
  return withAiState(
    row ?? { default_currency: 'INR', reply_target_minutes: 5, auto_reply_enabled: false, auto_reply_text: '', auto_reply_delay_minutes: 0 },
  );
}

export async function updateSettings(patch: WacrmSettingsPatch): Promise<WacrmSettings> {
  // Switched on with no model, it would answer nobody while the card said it was on.
  if (patch.auto_reply_enabled === true && !wacrmAi.configured) {
    throw Errors.validation(AI_NOT_CONFIGURED_MESSAGE, [{ field: 'auto_reply_enabled', message: 'Neither AUTOFILL_API_KEY nor GEMINI_API_KEY is set' }]);
  }
  const row = await one<StoredSettings>(
    `insert into wacrm_settings
       (id, default_currency, reply_target_minutes, auto_reply_enabled, auto_reply_text, auto_reply_delay_minutes, updated_at)
     values (true, coalesce($1, 'INR'), coalesce($2, 5), coalesce($3, false), coalesce($4, ''), coalesce($5, 0), now())
     on conflict (id) do update set
       default_currency = coalesce($1, wacrm_settings.default_currency),
       reply_target_minutes = coalesce($2, wacrm_settings.reply_target_minutes),
       auto_reply_enabled = coalesce($3, wacrm_settings.auto_reply_enabled),
       auto_reply_text = coalesce($4, wacrm_settings.auto_reply_text),
       auto_reply_delay_minutes = coalesce($5, wacrm_settings.auto_reply_delay_minutes),
       updated_at = now()
     returning ${SETTINGS_COLUMNS}`,
    [
      patch.default_currency ?? null,
      patch.reply_target_minutes ?? null,
      patch.auto_reply_enabled ?? null,
      patch.auto_reply_text ?? null,
      patch.auto_reply_delay_minutes ?? null,
    ],
  );
  return withAiState(row!);
}

/** What the sender can do right now, from env alone (there is no connect screen any more). */
export function sendingState() {
  return {
    /** The token and a phone number id are set. */
    ready: marketingSendingReady(),
    /** Every send goes to WHATSAPP_TEST_TO instead. */
    testMode: Boolean(marketingTestTo()),
    /** WACRM sends from its own number rather than the customer booking number. */
    separateSender: Boolean(env.WHATSAPP_MARKETING_PHONE_NUMBER_ID),
    /** WHATSAPP_WABA_ID is set, so templates can be synced, created, edited and deleted. */
    templatesReady: whatsappTemplatesReady(),
    /** WHATSAPP_APP_ID is set, so a template can have an image/video/document header. */
    headerUploadsReady: Boolean(env.WHATSAPP_APP_ID) && whatsappTemplatesReady(),
    countryCodes: env.WHATSAPP_COUNTRY_CODES,
  };
}

/** `/me`: the CRM's profile + account shapes, plus the sender's state and the server clock. */
export async function me(adminId: string) {
  const admin = await one<{ id: string; name: string; mobile: string; role: 'owner' | 'employee'; created_at: Date }>(
    'select id, name, mobile, role, created_at from admins where id = $1 and is_active',
    [adminId],
  );
  if (!admin) throw Errors.unauthenticated('Admin no longer authorized');
  const settings = await getSettings();
  return {
    profile: {
      id: admin.id,
      user_id: admin.id,
      full_name: admin.name,
      // Admins sign in with a mobile number and have no email.
      email: '',
      avatar_url: null,
      role: 'admin',
      beta_features: [] as string[],
      account_id: WACRM_ACCOUNT_ID,
      account_role: 'owner' as const,
      created_at: admin.created_at.toISOString(),
    },
    account: { id: WACRM_ACCOUNT_ID, name: WACRM_ACCOUNT_NAME, default_currency: settings.default_currency },
    settings,
    sending: sendingState(),
    serverTime: new Date().toISOString(),
  };
}

/**
 * Settings → Team members: a read-only roster of the platform's OWNER admins, the only people who
 * can open WACRM (and so the only ones a conversation or deal can be assigned to).
 */
export async function members() {
  const rows = await many<{ id: string; name: string; mobile: string; created_at: Date }>(
    `select id, name, mobile, created_at from admins where role = 'owner' and is_active order by created_at, id`,
  );
  return {
    members: rows.map((r) => ({
      user_id: r.id,
      full_name: r.name,
      email: null,
      avatar_url: null,
      role: 'owner' as const,
      joined_at: r.created_at.toISOString(),
      mobile: r.mobile,
    })),
  };
}

/** Meta is asked at most every 5 minutes (the CRM sent `max-age=300` for the same reason). */
const healthCache = createTtlCache<PhoneHealth>(5 * 60_000);

export async function health(): Promise<PhoneHealth> {
  const empty = { displayPhoneNumber: null, quality: 'UNKNOWN' as const, limit: null };
  if (!marketingSendingReady()) return { state: 'disconnected', ...empty };
  const cached = healthCache.get('sender');
  if (cached) return cached;
  const result = await whatsappPhoneHealth();
  if (!result.ok) {
    // Not cached: the next look should try again.
    return { state: result.reason === 'disabled' ? 'disconnected' : 'unavailable', ...empty };
  }
  const value: PhoneHealth = {
    state: 'connected',
    displayPhoneNumber: result.health.display_phone_number ?? null,
    quality: parseQualityRating(result.health.quality_rating),
    limit: parseMessagingLimit(result.health.whatsapp_business_manager_messaging_limit),
  };
  healthCache.set('sender', value);
  return value;
}
