import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { seal, unseal } from '../../domain/customer-data';
import { Errors } from '../../domain/errors';
import { exec, many, one, transaction } from '../../db/pool';
import { isSafeFetchError, safeGet, safePost } from '../../lib/safe-fetch';
import { emitMailcrmEvent } from './events';
import { enqueueJob, registerJob } from './jobs';
import { checkTargetAtSave, isLoopbackUrl } from './outbound';
import { requestGlobalRecalc, requestReserveLeads } from './queue/requests';
import { credentialFingerprint, getSetting, setSetting, SETTING } from './settings.service';

/**
 * Email verification (Quickly's email_verification.py and its background runner; docs/mailcrm.md
 * §Verification). Before a lead is emailed, its address can be checked with Mailtester Ninja or
 * with the owner's own HTTP API ("custom": a URL with `{email}`, one field of the JSON answer, and
 * which values of it mean good or bad).
 *
 * The result is kept on the lead (`verification_status`, `verification_raw`):
 *   valid / catch_all / unknown → sent as usual; invalid / risky → never sent (its queued emails
 *   are dropped); pending → waiting for the check, not sent yet.
 *
 * Fixed from Quickly:
 *  - An answer Mailtester gives without a verdict (no code and no message, or a key or credit
 *    problem) is "unknown". Quickly marked such leads invalid, so one bad key blocked a whole list.
 *  - The address is URL-encoded in both providers.
 *  - After 5 failed checks in a row (the provider is down, or the key stopped working) the run
 *    stops: the leads not checked yet go back to unverified and are sent as usual. The error is
 *    recorded once and `feature.error` fires once. Quickly kept trying every lead.
 *  - Leads waiting for a check while verification is off (or has no key or URL) go back to
 *    unverified instead of waiting forever.
 *  - "Test" only counts when an address got a real answer (valid or invalid). Quickly's custom
 *    test passed whatever came back.
 *  - The custom URL can carry an API key, so it is stored sealed, like the Mailtester key.
 */

export const VERIFY_JOB = 'verify_leads';
const JOB_LEADS = 500;
const CHUNK_MS = 20_000;
const MAX_FAILURES_IN_A_ROW = 5;
const TIMEOUT_MS = 15_000;
const MAILTESTER_URL = 'https://happy.mailtester.ninja/ninja';
const TEST_ADDRESS = 'test@gmail.com';
const SYNTHETIC = ['test@gmail.com', 'invalid@nonexistent-domain-xyz123.com'];

export const VERIFICATION_PROVIDERS = [
  { value: 'mailtester', label: 'Mailtester Ninja' },
  { value: 'custom', label: 'My own API (custom)' },
] as const;
export type VerificationProvider = (typeof VERIFICATION_PROVIDERS)[number]['value'];

export type VerifyStatus = 'valid' | 'invalid' | 'catch_all' | 'unknown' | 'risky';
/** Quickly's BLOCK_SEND_STATUSES. */
export const BLOCKING: readonly string[] = ['invalid', 'risky'];

export interface VerifyResult {
  email: string;
  status: VerifyStatus;
  /** The provider's JSON answer (null when there was none). */
  raw: unknown;
  message: string;
  /** The check itself failed (no answer, an error status, not JSON, not allowed). */
  failed: boolean;
}

export interface CustomConfig {
  url: string;
  method: 'GET' | 'POST';
  fieldPath: string;
  validValues: string[];
  invalidValues: string[];
}

const result = (email: string, status: VerifyStatus, message: string, extra: Partial<VerifyResult> = {}): VerifyResult => ({
  email,
  status,
  raw: null,
  message,
  failed: false,
  ...extra,
});
const failedCheck = (email: string, message: string): VerifyResult => result(email, 'unknown', message, { failed: true });

// ---- Network (replaceable in tests) ----

type Sleep = (ms: number) => Promise<void>;
let sleepImpl: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
export function setVerificationNetworkForTests(o: { fetch?: typeof fetchImpl | null; sleep?: Sleep | null }): void {
  if (o.fetch !== undefined) fetchImpl = o.fetch ?? ((url, init) => fetch(url, init));
  if (o.sleep !== undefined) sleepImpl = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
}

// ---- Mailtester Ninja ----

/** A message about the account (key, token, credits), not about the address. */
const ACCOUNT_PROBLEM = /\b(api ?key|key|token|credits?|quota|unauthori[sz]ed|forbidden|subscription)\b/i;

/** Quickly's _normalise, with the fix for answers that carry no verdict. */
export function normaliseMailtester(email: string, data: unknown): VerifyResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return failedCheck(email, 'Unrecognised answer');
  const d = data as Record<string, unknown>;
  const code = typeof d.code === 'string' ? d.code : '';
  const message = typeof d.message === 'string' ? d.message : '';
  if (!code && !message) return result(email, 'unknown', 'Unrecognised answer', { raw: data, failed: true });
  if (message && ACCOUNT_PROBLEM.test(message)) return result(email, 'unknown', message, { raw: data, failed: true });
  if (message === 'Catch-All') return result(email, 'catch_all', 'Catch-all domain', { raw: data });
  if (code === 'ok' || message === 'Accepted' || message === 'Limited') return result(email, 'valid', message || 'Valid', { raw: data });
  if (message === 'Low Quality' || message === 'Low Deliverability') return result(email, 'risky', message, { raw: data });
  return result(email, 'invalid', message || 'Invalid', { raw: data });
}

/** Three tries, 15 s each; a 429 waits 3·n s, an error 2 s (Quickly's loop). */
export async function verifyWithMailtester(email: string, apiKey: string): Promise<VerifyResult> {
  const url = `${MAILTESTER_URL}?key=${encodeURIComponent(apiKey)}&email=${encodeURIComponent(email)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 429) {
        await res.body?.cancel().catch(() => undefined);
        await sleepImpl(3000 * (attempt + 1));
        continue;
      }
      const text = await res.text();
      if (res.status !== 200) return failedCheck(email, `HTTP ${res.status}`);
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return failedCheck(email, 'Response was not valid JSON');
      }
      return normaliseMailtester(email, data);
    } catch (err) {
      // The key is in the URL (Mailtester's API), so the URL is never logged.
      logger.warn({ attempt: attempt + 1, err: (err as Error)?.name }, 'MailCRM Mailtester request failed');
      await sleepImpl(2000);
    }
  }
  return failedCheck(email, 'All retries exhausted');
}

// ---- Custom HTTP API ----

/** A dot path into the JSON answer ("result.status"; a number indexes a list). Missing → undefined. */
export function getNested(data: unknown, path: string): unknown {
  let v: unknown = data;
  for (const part of path.split('.')) {
    if (Array.isArray(v) && /^\d+$/.test(part)) v = v[Number(part)];
    else if (v && typeof v === 'object' && !Array.isArray(v)) v = (v as Record<string, unknown>)[part];
    else return undefined;
  }
  return v;
}

const normValue = (v: string) => v.trim().toLowerCase();
const cellText = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function normaliseCustom(cfg: CustomConfig, email: string, data: unknown): VerifyResult {
  const value = cfg.fieldPath ? getNested(data, cfg.fieldPath) : undefined;
  const v = normValue(cellText(value));
  const valid = new Set(cfg.validValues.map(normValue).filter(Boolean));
  const invalid = new Set(cfg.invalidValues.map(normValue).filter(Boolean));
  const status: VerifyStatus = v && valid.has(v) ? 'valid' : v && invalid.has(v) ? 'invalid' : 'unknown';
  return result(email, status, `field '${cfg.fieldPath}' = ${JSON.stringify(value ?? null)}`, { raw: data });
}

/** https, or http/https to this machine in development mode (a test API next to the server). */
export function customUrlProblem(url: string): string | null {
  if (!url.includes('{email}')) return 'The URL must contain {email}';
  let u: URL;
  try {
    u = new URL(url.split('{email}').join('test%40example.com'));
  } catch {
    return 'That does not look like a valid link';
  }
  if (u.username || u.password) return 'Links with a username or password are not supported';
  if (isLoopbackUrl(u.href)) return env.MAILCRM_MODE === 'development' ? null : 'Addresses on this machine are allowed only in development mode';
  if (u.protocol !== 'https:') return 'The URL must use https';
  return null;
}

export async function verifyWithCustom(cfg: CustomConfig, email: string): Promise<VerifyResult> {
  if (!cfg.url || !cfg.url.includes('{email}')) return failedCheck(email, 'Invalid URL template — must contain {email}');
  const url = cfg.url.split('{email}').join(encodeURIComponent(email));
  const problem = customUrlProblem(cfg.url);
  if (problem) return failedCheck(email, `URL not allowed: ${problem}`);
  const opts = {
    timeoutMs: TIMEOUT_MS,
    allowLoopback: env.MAILCRM_MODE === 'development',
    headers: { accept: 'application/json', 'user-agent': 'MailCRM-EmailVerification/1' },
  };
  try {
    const res = cfg.method === 'POST' ? await safePost(url, '', opts) : await safeGet(url, opts);
    if (res.status !== 200) return failedCheck(email, `HTTP ${res.status}`);
    let data: unknown;
    try {
      data = JSON.parse(res.body.toString('utf8'));
    } catch {
      return failedCheck(email, 'Response was not valid JSON');
    }
    return normaliseCustom(cfg, email, data);
  } catch (err) {
    if (isSafeFetchError(err)) {
      if (err.code === 'BLOCKED' || err.code === 'BAD_URL') return failedCheck(email, `URL not allowed: ${err.message}`);
      if (err.code === 'TIMEOUT') return failedCheck(email, `Request error: no answer within ${TIMEOUT_MS / 1000}s`);
      return failedCheck(email, `Request error: ${err.message}`);
    }
    return failedCheck(email, `Unexpected error: ${(err as Error)?.name ?? 'Error'}`);
  }
}

// ---- Settings ----

interface StoredVerification {
  enabled?: boolean;
  provider?: string;
  /** Sealed. */
  apiKey?: string;
  /** Sealed: it may carry the API's key. */
  customUrl?: string;
  customMethod?: string;
  customFieldPath?: string;
  customValidValues?: string[];
  customInvalidValues?: string[];
  tested?: boolean;
  testedFp?: string;
  lastError?: string;
  lastErrorAt?: string | null;
}

function unsealOrBlank(v: string | undefined, what: string): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    logger.warn(`MailCRM verification ${what} could not be unsealed; it has to be saved again`);
    return '';
  }
}

const readStored = async (): Promise<StoredVerification> => {
  const v = await getSetting<StoredVerification | null>(SETTING.verification, null);
  return v && typeof v === 'object' ? v : {};
};

const cleanList = (values: unknown): string[] =>
  Array.isArray(values) ? [...new Set(values.map((v) => String(v).trim()).filter(Boolean))].slice(0, 50) : [];

interface Config {
  enabled: boolean;
  provider: VerificationProvider;
  apiKey: string;
  custom: CustomConfig;
  stored: StoredVerification;
}

function toConfig(s: StoredVerification): Config {
  return {
    enabled: s.enabled === true,
    provider: s.provider === 'custom' ? 'custom' : 'mailtester',
    apiKey: unsealOrBlank(s.apiKey, 'key'),
    custom: {
      url: unsealOrBlank(s.customUrl, 'URL'),
      method: s.customMethod === 'POST' ? 'POST' : 'GET',
      fieldPath: s.customFieldPath ?? '',
      validValues: cleanList(s.customValidValues),
      invalidValues: cleanList(s.customInvalidValues),
    },
    stored: s,
  };
}

const loadConfig = async () => toConfig(await readStored());

/** Which settings a passed test vouches for: the key, or the whole custom mapping. */
function fingerprint(provider: VerificationProvider, apiKey: string, c: CustomConfig): Promise<string> {
  if (provider === 'mailtester') return credentialFingerprint(['verify', 'mailtester', apiKey]);
  const set = (l: string[]) => [...new Set(l.map(normValue))].sort();
  return credentialFingerprint(['verify', 'custom', c.url, c.method, c.fieldPath, set(c.validValues), set(c.invalidValues)]);
}

const usable = (c: Config) => c.enabled && (c.provider === 'mailtester' ? c.apiKey !== '' : c.custom.url.includes('{email}'));

/** Verification is on and has what it needs: new leads can be sent through it. */
export async function verificationActive(): Promise<boolean> {
  return usable(await loadConfig());
}

const mask = (v: string) => (!v ? '' : v.length <= 4 ? '****' : `${v.slice(0, 2)}***${v.slice(-2)}`);

export async function verificationView() {
  const c = await loadConfig();
  return {
    enabled: c.enabled,
    provider: c.provider,
    providers: VERIFICATION_PROVIDERS,
    apiKeySet: c.apiKey !== '',
    apiKeyMasked: mask(c.apiKey),
    customUrl: c.custom.url,
    customMethod: c.custom.method,
    customFieldPath: c.custom.fieldPath,
    customValidValues: c.custom.validValues,
    customInvalidValues: c.custom.invalidValues,
    connectionTested: c.stored.tested === true,
    lastError: c.stored.lastError ?? '',
    lastErrorAt: c.stored.lastErrorAt ?? null,
  };
}

/** Health → Email verification. */
export async function verificationHealth() {
  const c = await loadConfig();
  return {
    enabled: c.enabled,
    provider: c.provider,
    // The custom provider is configured by its URL, not a key.
    apiKeySet: c.provider === 'custom' ? c.custom.url.includes('{email}') : c.apiKey !== '',
    connectionTested: c.stored.tested === true,
    lastError: c.stored.lastError ?? '',
    lastErrorAt: c.stored.lastErrorAt ?? null,
  };
}

export interface SaveVerificationInput {
  enabled: boolean;
  provider: VerificationProvider;
  /** Blank keeps the saved key. */
  apiKey?: string;
  customUrl: string;
  customMethod: 'GET' | 'POST';
  customFieldPath: string;
  customValidValues: string[];
  customInvalidValues: string[];
}

async function assertCustomUrl(url: string): Promise<void> {
  const problem = customUrlProblem(url);
  if (problem) throw Errors.validation(`Custom URL rejected: ${problem}`, [{ field: 'customUrl', message: problem }]);
  const target = await checkTargetAtSave(url.split('{email}').join('test%40example.com'), { allowLoopback: env.MAILCRM_MODE === 'development' });
  if (target) throw Errors.validation(`Custom URL rejected: ${target}`, [{ field: 'customUrl', message: target }]);
}

export async function saveVerification(input: SaveVerificationInput) {
  const prev = await loadConfig();
  const custom: CustomConfig = {
    url: input.customUrl.trim(),
    method: input.customMethod,
    fieldPath: input.customFieldPath.trim(),
    validValues: cleanList(input.customValidValues),
    invalidValues: cleanList(input.customInvalidValues),
  };
  if (custom.url) await assertCustomUrl(custom.url);
  if (input.provider === 'custom' && input.enabled && !custom.url) {
    throw Errors.validation('Enter the URL of your verification API', [{ field: 'customUrl', message: 'required' }]);
  }
  const newKey = (input.apiKey ?? '').trim();
  const apiKey = newKey || prev.apiKey;
  const [fpNext, fpStored] = await Promise.all([fingerprint(input.provider, apiKey, custom), fingerprint(prev.provider, prev.apiKey, prev.custom)]);
  const tested = fpNext === fpStored ? prev.stored.tested === true : !!prev.stored.testedFp && fpNext === prev.stored.testedFp;
  if (input.enabled && !tested) {
    throw Errors.validation('Run "Test Connection" and verify credentials successfully before enabling email verification.', [
      { field: 'enabled', message: 'test the connection first' },
    ]);
  }
  await setSetting(SETTING.verification, {
    ...prev.stored,
    enabled: input.enabled,
    provider: input.provider,
    apiKey: newKey ? seal(newKey) : (prev.stored.apiKey ?? ''),
    customUrl: custom.url ? seal(custom.url) : '',
    customMethod: custom.method,
    customFieldPath: custom.fieldPath,
    customValidValues: custom.validValues,
    customInvalidValues: custom.invalidValues,
    tested,
  } satisfies StoredVerification);
  // Nothing will check the leads still waiting: they go back to unverified and are planned.
  if (!input.enabled && (await releaseAllPending()) > 0) await requestGlobalRecalc('verification_off');
  return { ok: true, ...(await verificationView()) };
}

/** A test passed: remember for which settings, and mark the saved ones tested when they match. */
async function recordPassedTest(fp: string): Promise<boolean> {
  const c = await loadConfig();
  const tested = (await fingerprint(c.provider, c.apiKey, c.custom)) === fp ? true : c.stored.tested === true;
  await setSetting(SETTING.verification, { ...c.stored, testedFp: fp, tested, lastError: '', lastErrorAt: null } satisfies StoredVerification);
  return tested;
}

/** Settings → Test connection for Mailtester: checks one known address with the typed or saved key. */
export async function testMailtester(typedKey?: string) {
  const c = await loadConfig();
  const apiKey = (typedKey ?? '').trim() || c.apiKey;
  if (!apiKey) throw Errors.validation('No API key configured for email verification', [{ field: 'apiKey', message: 'required' }]);
  const r = await verifyWithMailtester(TEST_ADDRESS, apiKey);
  const ok = r.status !== 'unknown';
  const connectionTested = ok ? await recordPassedTest(await fingerprint('mailtester', apiKey, c.custom)) : c.stored.tested === true;
  return { ok, status: r.status, message: r.message, connectionTested };
}

export interface CustomTestInput extends CustomConfig {
  /** Up to 20; none = two mailboxes, two leads and two made-up addresses. */
  testEmails: string[];
}

async function sampleEmails(): Promise<{ email: string; source: string }[]> {
  const out: { email: string; source: string }[] = [];
  const boxes = await many<{ email: string }>('select email from mailcrm_mailbox where not detached order by created_at limit 2');
  for (const b of boxes) out.push({ email: b.email, source: 'inbox' });
  const leads = await many<{ email: string }>('select email from mailcrm_lead where not (lower(email) = any($1::text[])) order by created_at limit 2', [
    out.map((o) => o.email.toLowerCase()),
  ]);
  for (const l of leads) out.push({ email: l.email, source: 'lead' });
  for (const s of SYNTHETIC) out.push({ email: s, source: 'synthetic' });
  return out;
}

async function inParallel<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/**
 * The wizard's test: the given (unsaved) mapping against a few addresses, with each raw answer.
 * Nothing is saved; a run where some address came back valid or invalid counts as a passed test
 * for exactly this mapping.
 */
export async function testCustom(input: CustomTestInput) {
  const cfg: CustomConfig = {
    url: input.url.trim(),
    method: input.method,
    fieldPath: input.fieldPath.trim(),
    validValues: cleanList(input.validValues),
    invalidValues: cleanList(input.invalidValues),
  };
  await assertCustomUrl(cfg.url);
  const targets = input.testEmails.length
    ? input.testEmails.map((e) => e.trim()).filter(Boolean).slice(0, 20).map((email) => ({ email, source: 'user' }))
    : await sampleEmails();
  const results = await inParallel(targets, 4, async (t) => {
    const r = await verifyWithCustom(cfg, t.email);
    return {
      email: t.email,
      source: t.source,
      status: r.status,
      rawFieldValue: r.raw !== null && cfg.fieldPath ? (getNested(r.raw, cfg.fieldPath) ?? null) : null,
      rawResponse: r.raw,
      message: r.message,
    };
  });
  const ok = results.some((r) => r.status === 'valid' || r.status === 'invalid');
  const c = await loadConfig();
  const connectionTested = ok ? await recordPassedTest(await fingerprint('custom', c.apiKey, cfg)) : c.stored.tested === true;
  return { ok, results, connectionTested };
}

async function recordRunError(message: string): Promise<void> {
  const s = await readStored();
  await setSetting(SETTING.verification, { ...s, lastError: message.slice(0, 500), lastErrorAt: new Date().toISOString() } satisfies StoredVerification);
}

// ---- Leads ----

/** Plan the given leads' enrollments again, one request per campaign. */
async function replanLeads(leadIds: string[]): Promise<void> {
  if (!leadIds.length) return;
  const rows = await many<{ campaign_id: string; ids: string[] }>(
    `select campaign_id, array_agg(id) as ids from mailcrm_campaign_lead where lead_id = any($1::uuid[]) group by campaign_id`,
    [leadIds],
  );
  for (const r of rows) await requestReserveLeads(r.campaign_id, r.ids);
}

/** Waiting leads back to unverified (and planned). Returns how many. */
async function releasePending(leadIds: string[]): Promise<number> {
  const released = await many<{ id: string }>(
    `update mailcrm_lead set verification_status = null, updated_at = now()
      where id = any($1::uuid[]) and verification_status = 'pending' returning id`,
    [leadIds],
  );
  await replanLeads(released.map((r) => r.id));
  return released.length;
}

async function releaseAllPending(): Promise<number> {
  return exec(`update mailcrm_lead set verification_status = null, updated_at = now() where verification_status = 'pending'`);
}

/**
 * Queue a check of these leads, in jobs of 500. `reverify` re-checks leads that already have a
 * result and only writes a changed one; otherwise the leads wait as pending (not sent) until checked.
 */
export async function enqueueVerification(leadIds: string[], opts: { campaignId?: string; reverify?: boolean; reason?: string } = {}): Promise<void> {
  const ids = [...new Set(leadIds)];
  if (!ids.length) return;
  if (!opts.reverify) {
    await exec(`update mailcrm_lead set verification_status = 'pending', updated_at = now() where id = any($1::uuid[])`, [ids]);
    // Not sent until checked, so they hold no places in the queue meanwhile.
    await exec(
      `delete from mailcrm_queue_slot where campaign_lead_id in (select id from mailcrm_campaign_lead where lead_id = any($1::uuid[]))`,
      [ids],
    );
  }
  for (let i = 0; i < ids.length; i += JOB_LEADS) {
    await enqueueJob(VERIFY_JOB, { leadIds: ids.slice(i, i + JOB_LEADS), campaignId: opts.campaignId, reverify: opts.reverify === true, reason: opts.reason });
  }
}

/** Leads whose verification result is still waiting, and whether a check is queued or running. */
export async function campaignVerificationRunning(campaignId: string): Promise<boolean> {
  const r = await one(`select 1 from mailcrm_job where kind = $1 and status in ('queued', 'running') and payload->>'campaignId' = $2 limit 1`, [
    VERIFY_JOB,
    campaignId,
  ]);
  return !!r;
}

/**
 * Campaign → Leads → Verify all. Without `reverify`, the leads that were never checked; with it,
 * every lead of the campaign. `needsReverify` tells the panel to offer re-checking when there is
 * nothing new. 409 while verification is off (Quickly queued a run that then did nothing).
 */
export async function verifyCampaignLeads(campaignId: string, reverify: boolean) {
  const campaign = await one('select 1 from mailcrm_campaign where id = $1', [campaignId]);
  if (!campaign) throw Errors.notFound('Campaign not found');
  if (!(await verificationActive())) {
    throw Errors.conflict('VERIFICATION_OFF', 'Email verification is off. Turn it on in Settings → Email verification first.');
  }
  const counted = await one<{ n: string }>(
    `select count(*) as n from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
      where cl.campaign_id = $1 and l.verification_status is not null`,
    [campaignId],
  );
  const totalVerified = Number(counted?.n ?? 0);
  const ids = (
    await many<{ id: string }>(
      `select l.id from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
        where cl.campaign_id = $1 ${reverify ? '' : 'and l.verification_status is null'}`,
      [campaignId],
    )
  ).map((r) => r.id);
  if (!ids.length) return { ok: true, message: 'No unverified leads found', queued: 0, needsReverify: totalVerified > 0, totalVerified };
  await enqueueVerification(ids, { campaignId, reverify, reason: reverify ? 'reverify' : 'verify_all' });
  return { ok: true, queued: ids.length, needsReverify: false, totalVerified };
}

interface VerifyJobPayload {
  leadIds: string[];
  campaignId?: string;
  reverify?: boolean;
  reason?: string;
  /** Carried from one part of a run to the next. */
  failuresInARow?: number;
}

async function check(c: Config, email: string): Promise<VerifyResult> {
  return c.provider === 'custom' ? verifyWithCustom(c.custom, email) : verifyWithMailtester(email, c.apiKey);
}

/**
 * Checks leads one at a time, about 20 seconds' worth per job (the job runner does one job at a
 * time, so a long list must not hold up webhooks and queue rebuilds), then queues the rest.
 * Each part plans the leads it found sendable, so early results go out without waiting for the
 * whole list (Quickly flushed every 60 seconds).
 */
export async function handleVerifyJob(p: VerifyJobPayload): Promise<void> {
  const c = await loadConfig();
  if (!usable(c)) {
    await releasePending(p.leadIds);
    return;
  }
  const started = Date.now();
  const remaining = [...p.leadIds];
  const sendable: string[] = [];
  const changed: Record<string, unknown>[] = [];
  let failures = p.failuresInARow ?? 0;
  let stopped: VerifyResult | null = null;

  while (remaining.length && Date.now() - started < CHUNK_MS) {
    const leadId = remaining.shift()!;
    const lead = await one<{ email: string; verification_status: string | null; legacy_status: string }>(
      'select email, verification_status, legacy_status from mailcrm_lead where id = $1',
      [leadId],
    );
    // Gone, or (first checks) already decided some other way meanwhile.
    if (!lead || (!p.reverify && lead.verification_status !== 'pending')) continue;
    const r = await check(c, lead.email);
    failures = r.failed ? failures + 1 : 0;
    if (failures >= MAX_FAILURES_IN_A_ROW) {
      stopped = r;
      remaining.unshift(leadId);
      break;
    }
    if (p.reverify && lead.verification_status === r.status) continue;
    await transaction(async (db) => {
      await db.query(`update mailcrm_lead set verification_status = $2, verification_raw = $3::jsonb, updated_at = now() where id = $1`, [
        leadId,
        r.status,
        JSON.stringify({ provider: c.provider, message: r.message, checkedAt: new Date().toISOString(), response: r.raw }),
      ]);
      if (BLOCKING.includes(r.status)) {
        await db.query(`delete from mailcrm_queue_slot where campaign_lead_id in (select id from mailcrm_campaign_lead where lead_id = $1)`, [leadId]);
      }
    });
    if (!BLOCKING.includes(r.status)) sendable.push(leadId);
    if (p.reverify) {
      changed.push({
        lead_id: leadId,
        lead_email: lead.email,
        old_verification_status: lead.verification_status,
        new_verification_status: r.status,
        old_lead_status: lead.legacy_status,
        new_lead_status: lead.legacy_status,
      });
    }
  }

  await replanLeads(sendable);
  for (const data of changed) await emitMailcrmEvent('lead.verification_changed', data);

  if (stopped) {
    const error = `${stopped.message} (${MAX_FAILURES_IN_A_ROW} checks in a row failed; the leads not checked yet were let through unverified)`;
    logger.warn({ provider: c.provider, left: remaining.length }, 'MailCRM verification stopped after repeated failures');
    if (!p.reverify) await releasePending(remaining);
    await recordRunError(error);
    await emitMailcrmEvent('feature.error', { feature: 'email_verification', label: 'Email Verification', error });
    return;
  }
  if (remaining.length) {
    await enqueueJob(VERIFY_JOB, { ...p, leadIds: remaining, failuresInARow: failures });
  }
}

registerJob(VERIFY_JOB, (payload: VerifyJobPayload) => handleVerifyJob(payload));
