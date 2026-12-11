import { createHmac, randomBytes } from 'node:crypto';
import { exec, many, one } from '../../db/pool';

/**
 * MailCRM settings (`mailcrm_setting`, key → JSON). Read on every send and every planner pass, so
 * values are cached for a few seconds; a write clears the cache at once in this process (the API
 * runs as one replica, docs/09-background-jobs.md).
 *
 * Secrets stored here are sealed by their owner module before they arrive, never in clear.
 */

const TTL_MS = 5_000;
const cache = new Map<string, { value: unknown; at: number }>();

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return (hit.value ?? fallback) as T;
  const row = await one<{ value: unknown }>(`select value from mailcrm_setting where key = $1`, [key]);
  cache.set(key, { value: row?.value ?? null, at: Date.now() });
  return (row?.value ?? fallback) as T;
}

/** Object settings merge over their defaults, so a key added later has a value on old rows. */
export async function getSettingObject<T extends object>(key: string, defaults: T): Promise<T> {
  const stored = await getSetting<Partial<T> | null>(key, null);
  return { ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) };
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await exec(
    `insert into mailcrm_setting (key, value, updated_at) values ($1, $2::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
  cache.delete(key);
}

export async function deleteSetting(key: string): Promise<void> {
  await exec(`delete from mailcrm_setting where key = $1`, [key]);
  cache.delete(key);
}

export async function settingsWithPrefix(prefix: string): Promise<Record<string, unknown>> {
  const rows = await many<{ key: string; value: unknown }>(
    `select key, value from mailcrm_setting where key like $1 || '%'`,
    [prefix],
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Tests and restores: forget everything cached. */
export function clearSettingsCache(): void {
  cache.clear();
  salt = null;
}

let salt: Promise<string> | null = null;

/**
 * This install's random salt, for hashed ids and credential fingerprints. Created on first use:
 * the first writer wins and everyone reads that one back, so two callers at once (two fingerprints
 * compared side by side, or two processes) never end up with different salts.
 */
export function instanceSalt(): Promise<string> {
  salt ??= (async () => {
    const existing = await getSetting<string | null>(SETTING.instanceSalt, null);
    if (existing) return existing;
    await exec(
      `insert into mailcrm_setting (key, value, updated_at) values ($1, $2::jsonb, now()) on conflict (key) do nothing`,
      [SETTING.instanceSalt, JSON.stringify(randomBytes(16).toString('hex'))],
    );
    cache.delete(SETTING.instanceSalt);
    const stored = await getSetting<string | null>(SETTING.instanceSalt, null);
    if (!stored) throw new Error('MailCRM could not store its instance salt');
    return stored;
  })().catch((err) => {
    salt = null;
    throw err;
  });
  return salt;
}

/**
 * A keyed hash of a set of credentials, so a setting can remember WHICH credentials passed
 * "Test connection" without storing them twice. Equal parts give equal fingerprints.
 */
export async function credentialFingerprint(parts: readonly unknown[]): Promise<string> {
  return createHmac('sha256', await instanceSalt()).update(JSON.stringify(parts)).digest('hex');
}

/** Keys used across modules, in one place so two modules never spell one differently. */
export const SETTING = {
  timeOffsetDays: 'time_offset_days',
  testMode: 'test_mode',
  schedulingStrategy: 'scheduling_strategy',
  queueMode: 'queue_mode',
  globalRecalcFinishedAt: 'global_recalc_finished_at',
  globalRecalcFailedAt: 'global_recalc_failed_at',
  horizonExtendedAt: 'queue_horizon_extended_at',
  queueAuditMode: 'queue_audit_mode',
  queueAuditState: 'queue_audit_state',
  queueAuditLastRepairAt: 'queue_audit_last_repair_at',
  queueAuditLegacyWins: 'queue_audit_legacy_wins',
  queueAuditLegacyLatched: 'queue_audit_legacy_latched',
  queueAuditLatchClearedAt: 'queue_audit_latch_cleared_at',
  unibox: 'unibox',
  ai: 'ai',
  verification: 'email_verification',
  preSendHook: 'pre_send_hook',
  backup: 'backup',
  schedulerState: 'scheduler_state',
  instanceSalt: 'instance_salt',
  aiNoTemperature: 'ai_no_temperature',
} as const;
