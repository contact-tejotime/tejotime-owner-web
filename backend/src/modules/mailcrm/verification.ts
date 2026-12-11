import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { Errors } from '../../domain/errors';
import { exec, many, one, transaction } from '../../db/pool';
import { emitMailcrmEvent } from './events';
import { enqueueJob, registerJob } from './jobs';
import { requestGlobalRecalc, requestReserveLeads } from './queue/requests';
import { credentialFingerprint, getSetting, setSetting, SETTING } from './settings.service';

/**
 * Email verification (Quickly's email_verification.py and its background runner; docs/mailcrm.md
 * §5D.2). Before a lead is emailed, its address is checked with Mailtester Ninja.
 *
 * The key comes from the backend env, MAILCRM_MAILTESTER_API_KEY, never from Settings (owner,
 * 2026-12-11), as the AI classifier's does. Settings only switches verification on or off and tests
 * the connection. Quickly had a provider picker (Mailtester, or the owner's own API set up in five
 * steps) and a typed key; MailCRM had them too until this change. A key or a custom API saved then is
 * no longer read, and the next save drops it.
 *
 * The result is kept on the lead (`verification_status`, `verification_raw`):
 *   valid / catch_all / unknown → sent as usual; invalid / risky → never sent (its queued emails
 *   are dropped); pending → waiting for the check, not sent yet.
 *
 * Switching on needs a passed connection test of the env's key, and runs one when the last pass was
 * for another key (the env changed since) or there was none. The key that passed is remembered as a
 * keyed fingerprint, so a changed key reads as "not tested" until the next test.
 *
 * Fixed from Quickly:
 *  - An answer Mailtester gives without a verdict (no code and no message, or a key or credit
 *    problem) is "unknown". Quickly marked such leads invalid, so one bad key blocked a whole list.
 *  - The address is URL-encoded.
 *  - After 5 failed checks in a row (Mailtester is down, or the key stopped working) the run stops:
 *    the leads not checked yet go back to unverified and are sent as usual. The error is recorded
 *    once and `feature.error` fires once. Quickly kept trying every lead.
 *  - Leads waiting for a check while verification is off (or the env has no key) go back to
 *    unverified instead of waiting forever.
 *  - "Test" only counts when the address got a real answer, not "unknown".
 */

export const VERIFY_JOB = 'verify_leads';
const JOB_LEADS = 500;
const CHUNK_MS = 20_000;
const MAX_FAILURES_IN_A_ROW = 5;
const TIMEOUT_MS = 15_000;
const TEST_ADDRESS = 'test@gmail.com';

/** Where verification's settings come from: shown in Settings, Health and the errors below. */
export const VERIFY_ENV = { provider: 'mailtester', providerLabel: 'Mailtester Ninja', keyVar: 'MAILCRM_MAILTESTER_API_KEY' } as const;

/** The env's Mailtester key, or '' while MAILCRM_MAILTESTER_API_KEY is blank. */
const envKey = () => env.MAILCRM_MAILTESTER_API_KEY.trim();

const NO_KEY = `Set ${VERIFY_ENV.keyVar} in the backend env and restart the backend: the Mailtester Ninja key comes from there.`;

export type VerifyStatus = 'valid' | 'invalid' | 'catch_all' | 'unknown' | 'risky';
/** Quickly's BLOCK_SEND_STATUSES. */
export const BLOCKING: readonly string[] = ['invalid', 'risky'];

export interface VerifyResult {
  email: string;
  status: VerifyStatus;
  /** Mailtester's JSON answer (null when there was none). */
  raw: unknown;
  message: string;
  /** The check itself failed (no answer, an error status, not JSON, a key or credit problem). */
  failed: boolean;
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

/**
 * Three tries, 15 s each; a 429 waits 3·n s, an error 2 s (Quickly's loop). The address is
 * MAILCRM_MAILTESTER_URL, which is Mailtester's own unless a smoke test points it at a stand-in.
 */
export async function verifyWithMailtester(email: string, apiKey: string): Promise<VerifyResult> {
  const url = `${env.MAILCRM_MAILTESTER_URL}?key=${encodeURIComponent(apiKey)}&email=${encodeURIComponent(email)}`;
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

// ---- Settings ----

/**
 * What Settings keeps. Rows saved before 2026-12-11 also hold `provider`, a sealed `apiKey`, the
 * custom API's `custom…` fields and `tested`: nothing reads them, and `writeStored` drops them.
 */
interface StoredVerification {
  enabled?: boolean;
  /** Fingerprint of the env key that last passed a test. */
  testedFp?: string;
  lastError?: string;
  lastErrorAt?: string | null;
}

const readStored = async (): Promise<StoredVerification> => {
  const v = await getSetting<StoredVerification | null>(SETTING.verification, null);
  return v && typeof v === 'object' ? v : {};
};

/** Only the fields this version keeps, so a pre-2026-12-11 row loses its saved key and custom API. */
const writeStored = (v: StoredVerification) =>
  setSetting(SETTING.verification, { enabled: v.enabled === true, testedFp: v.testedFp ?? '', lastError: v.lastError ?? '', lastErrorAt: v.lastErrorAt ?? null });

/** The fingerprint a typed Mailtester key got before 2026-12-11 too, so a key tested then still counts once it is in the env. */
const fingerprint = (apiKey: string) => credentialFingerprint(['verify', 'mailtester', apiKey]);

/** Whether the env's current key is the one that last passed a test. */
async function envTested(s: StoredVerification, key: string): Promise<boolean> {
  return key !== '' && !!s.testedFp && s.testedFp === (await fingerprint(key));
}

/** Verification is on and the env has a key: new leads are checked before they are sent. */
export async function verificationActive(): Promise<boolean> {
  return (await readStored()).enabled === true && envKey() !== '';
}

/** The key itself never leaves the server, masked or not: only whether the env has one. */
export async function verificationView() {
  const s = await readStored();
  return {
    enabled: s.enabled === true,
    provider: VERIFY_ENV.provider,
    providerLabel: VERIFY_ENV.providerLabel,
    apiKeySet: envKey() !== '',
    keyVar: VERIFY_ENV.keyVar,
    connectionTested: await envTested(s, envKey()),
    lastError: s.lastError ?? '',
    lastErrorAt: s.lastErrorAt ?? null,
  };
}

/** Health → Email verification: what Settings shows. */
export const verificationHealth = verificationView;

/**
 * The on switch, the only setting left. Switching on runs the connection test first unless the
 * env's key already passed one, and refuses with Mailtester's answer when it fails, so verification
 * is never on with a key that doesn't work. Switching off never calls Mailtester; the leads waiting
 * for a check go back to unverified and are planned.
 */
export async function saveVerification(input: { enabled: boolean }) {
  const stored = await readStored();
  if (!input.enabled) {
    await writeStored({ ...stored, enabled: false });
    if ((await releaseAllPending()) > 0) await requestGlobalRecalc('verification_off');
    return { ok: true as const, ...(await verificationView()) };
  }
  const key = envKey();
  if (!key) throw Errors.validation(NO_KEY, [{ field: 'enabled', message: `${VERIFY_ENV.keyVar} is not set` }]);
  let testedFp = stored.testedFp;
  if (!(await envTested(stored, key))) {
    const r = await verifyWithMailtester(TEST_ADDRESS, key);
    if (r.status === 'unknown') throw Errors.validation(`The connection test failed: ${r.message}`, [{ field: 'enabled', message: r.message }]);
    testedFp = await fingerprint(key);
  }
  await writeStored({ ...stored, enabled: true, testedFp, lastError: '', lastErrorAt: null });
  return { ok: true as const, ...(await verificationView()) };
}

/** "Test connection": checks one known address with the env's key. It passes when the answer has a verdict. */
export async function testVerification(): Promise<{ ok: boolean; status: VerifyStatus; message: string; connectionTested: boolean }> {
  const key = envKey();
  if (!key) throw Errors.validation(NO_KEY, [{ field: 'enabled', message: `${VERIFY_ENV.keyVar} is not set` }]);
  const stored = await readStored();
  const r = await verifyWithMailtester(TEST_ADDRESS, key);
  if (r.status === 'unknown') return { ok: false, status: r.status, message: r.message, connectionTested: await envTested(stored, key) };
  await writeStored({ ...stored, testedFp: await fingerprint(key), lastError: '', lastErrorAt: null });
  return { ok: true, status: r.status, message: r.message, connectionTested: true };
}

async function recordRunError(message: string): Promise<void> {
  const s = await readStored();
  await writeStored({ ...s, lastError: message.slice(0, 500), lastErrorAt: new Date().toISOString() });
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
 * Quickly's Campaign → Leads → Verify all, API-only since the panel stopped showing verification
 * (owner, 2026-12-11). Without `reverify`, the leads that were never checked; with it, every lead of
 * the campaign. `needsReverify` says re-checking is all that is left when there is nothing new. 409
 * while verification is off or the env has no key (Quickly queued a run that then did nothing). The
 * message names the route, since there is no screen left to switch it on.
 */
export async function verifyCampaignLeads(campaignId: string, reverify: boolean) {
  const campaign = await one('select 1 from mailcrm_campaign where id = $1', [campaignId]);
  if (!campaign) throw Errors.notFound('Campaign not found');
  if (!(await verificationActive())) {
    throw Errors.conflict(
      'VERIFICATION_OFF',
      envKey()
        ? 'Email verification is off. Turn it on first: POST /settings/email-verification with {"enabled": true}.'
        : `Email verification is off: ${VERIFY_ENV.keyVar} isn't set in the backend env. Set it, restart the backend, and turn verification on: POST /settings/email-verification with {"enabled": true}.`,
    );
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

/**
 * Checks leads one at a time, about 20 seconds' worth per job (the job runner does one job at a
 * time, so a long list must not hold up webhooks and queue rebuilds), then queues the rest.
 * Each part plans the leads it found sendable, so early results go out without waiting for the
 * whole list (Quickly flushed every 60 seconds).
 */
export async function handleVerifyJob(p: VerifyJobPayload): Promise<void> {
  const key = (await verificationActive()) ? envKey() : '';
  if (!key) {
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
    const r = await verifyWithMailtester(lead.email, key);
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
        JSON.stringify({ provider: VERIFY_ENV.provider, message: r.message, checkedAt: new Date().toISOString(), response: r.raw }),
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
    logger.warn({ provider: VERIFY_ENV.provider, left: remaining.length }, 'MailCRM verification stopped after repeated failures');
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
