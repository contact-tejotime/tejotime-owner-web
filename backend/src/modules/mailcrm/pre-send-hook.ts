import { createHmac } from 'node:crypto';
import { logger } from '../../config/logger';
import { seal, unseal } from '../../domain/customer-data';
import { Errors } from '../../domain/errors';
import { exec } from '../../db/pool';
import { isSafeFetchError, safePost } from '../../lib/safe-fetch';
import { checkTargetAtSave, hostOf, LOOPBACK_HOSTS } from './outbound';
import { getSetting, setSetting, SETTING } from './settings.service';

/**
 * The pre-send hook (Quickly's app/pre_send_hook.py; docs/mailcrm.md §Pre-send hook). Right before
 * an email goes out, MailCRM can ask ONE endpoint of the owner's choosing whether to go ahead. It
 * answers `allow`, `hold` or `deny`:
 *   - allow: send;
 *   - hold: keep the email queued and ask again after `retry_after_seconds` (6 h by default, at most 7 days);
 *   - deny: pause the lead in that campaign and drop its queued emails.
 * A hook that cannot answer (timeout, error status, bad JSON) follows `onError`: `allow` sends
 * anyway (Quickly's default, fail open), `hold` keeps the email for a later pass.
 *
 * Off until a URL is set. URL, secret, failure policy, which emails are checked and which lead
 * fields are sent live in Settings (`pre_send_hook`, the secret sealed). Quickly's PRE_SEND_HOOK_*
 * env overrides are dropped (owner, 2026-12-10: no configuration in env beyond the Zoho mailboxes).
 * Never asked in test mode. A fixed 3-second timeout applies.
 *
 * Requests are signed: `X-MailCRM-Signature: v1=<hex HMAC-SHA256 of "<X-MailCRM-Timestamp>.<body>">`.
 * An allow or deny is reused for 30 days for the same lead and hook host, a hold until its retry
 * time; an error is never reused. The latest answer is kept on the lead (`pre_send_decision`,
 * `pre_send_check`).
 */

export const HOOK_CONTRACT_VERSION = 1;
export const HOOK_TIMEOUT_MS = 3_000;
export const DEFAULT_HOLD_RETRY_MS = 6 * 3_600_000;
export const MAX_HOLD_RETRY_MS = 7 * 86_400_000;
export const DECISION_TTL_MS = 30 * 86_400_000;
const TEXT_LIMIT = 300;

export type HookOnError = 'allow' | 'hold';
export type HookScope = 'first' | 'all';
export type HookFields = 'minimal' | 'contact';
export type HookAnswer = 'allow' | 'hold' | 'deny';
const ANSWERS: readonly string[] = ['allow', 'hold', 'deny'];

export interface HookConfig {
  url: string;
  secret: string;
  onError: HookOnError;
  scope: HookScope;
  fields: HookFields;
}

export interface HookDecision {
  decision: HookAnswer | 'error';
  reason: string;
  reference: string;
  retryAfterMs: number | null;
  cached: boolean;
  error: string;
}

/** What is kept on the lead as `pre_send_check`. */
export interface StoredCheck {
  decision: HookAnswer | 'error';
  reason: string | null;
  reference: string | null;
  error: string | null;
  checkedAt: string;
  retryAt: string | null;
  host: string;
}

/** The Settings row; `secret` is sealed. */
interface StoredHook {
  url?: string;
  secret?: string;
  onError?: string;
  scope?: string;
  fields?: string;
}

/** HTTPS only, except plain HTTP to this machine for a hook running next to the API. */
export function hookUrlAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname) return true;
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(hostOf(url));
  } catch {
    return false;
  }
}

const decision = (d: HookDecision['decision'], extra: Partial<HookDecision> = {}): HookDecision => ({
  decision: d,
  reason: '',
  reference: '',
  retryAfterMs: null,
  cached: false,
  error: '',
  ...extra,
});

/** Whitespace collapsed, cut to `limit`; null/undefined → ''. */
function text(value: unknown, limit: number): string {
  if (value === null || value === undefined) return '';
  return String(value).split(/\s+/).filter(Boolean).join(' ').slice(0, limit);
}

/** "deny: reason (ref R-1; error)" — Quickly's HookDecision.summary(). */
export function decisionSummary(d: Pick<HookDecision, 'decision' | 'reason' | 'reference' | 'error'>): string {
  const parts = [d.decision as string];
  if (d.reason) parts.push(d.reason);
  if (d.reference) parts.push(`ref ${d.reference}`);
  if (d.error) parts.push(d.error);
  return parts.slice(0, 2).join(': ') + (parts.length < 3 ? '' : ` (${parts.slice(2).join('; ')})`);
}

// ---- Configuration ----

function unsealOrBlank(v: string | undefined): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    // A secret sealed under another key: treat as unset rather than signing with garbage.
    logger.warn('MailCRM pre-send hook secret could not be unsealed; requests go unsigned until it is saved again');
    return '';
  }
}

/** Settings, then the defaults. A URL that is not https (or http to localhost) is ignored. */
export async function loadHookConfig(): Promise<HookConfig> {
  const stored = (await getSetting<StoredHook | null>(SETTING.preSendHook, null)) ?? {};
  let url = (stored.url ?? '').trim();
  if (url && !hookUrlAllowed(url)) {
    logger.warn('MailCRM pre-send hook: ignoring a URL that is not https (or http to localhost)');
    url = '';
  }
  return {
    url,
    secret: unsealOrBlank(stored.secret),
    onError: stored.onError === 'hold' ? 'hold' : 'allow',
    scope: stored.scope === 'all' ? 'all' : 'first',
    fields: stored.fields === 'contact' ? 'contact' : 'minimal',
  };
}

/** The hook to ask before a send, or null when none is set. */
export async function activeHook(): Promise<HookConfig | null> {
  const c = await loadHookConfig();
  return c.url ? c : null;
}

/** `first` checks only a lead's first email (step position 0); `all` checks every one. */
export function hookChecksStep(c: Pick<HookConfig, 'scope'>, stepPosition: number): boolean {
  return c.scope === 'all' || stepPosition === 0;
}

/** Settings → Pre-send hook. The secret is never returned. */
export async function hookSettingsView() {
  const c = await loadHookConfig();
  return { url: c.url, secretSet: c.secret !== '', onError: c.onError, scope: c.scope, fields: c.fields };
}

export interface SaveHookInput {
  url: string;
  secret?: string | null;
  clearSecret?: boolean;
  onError: HookOnError;
  scope: HookScope;
  fields: HookFields;
}

export async function saveHookSettings(input: SaveHookInput) {
  const url = input.url.trim();
  if (url) {
    if (!hookUrlAllowed(url)) throw Errors.validation('Hook URL must be https (or http://localhost for development)', [{ field: 'url', message: 'https only' }]);
    // A hook may run next to the API (Quickly allowed http://localhost for it).
    const problem = await checkTargetAtSave(url, { allowLoopback: true });
    if (problem) throw Errors.validation(`Hook URL rejected: ${problem}`, [{ field: 'url', message: problem }]);
  }
  const prev = (await getSetting<StoredHook | null>(SETTING.preSendHook, null)) ?? {};
  const secret = (input.secret ?? '').trim();
  const next: StoredHook = {
    url,
    secret: input.clearSecret ? '' : secret ? seal(secret) : (prev.secret ?? ''),
    onError: input.onError,
    scope: input.scope,
    fields: input.fields,
  };
  await setSetting(SETTING.preSendHook, next);
  return hookSettingsView();
}

// ---- The request ----

export interface HookLead {
  id: string;
  email: string;
  name: string | null;
  custom_data: Record<string, unknown> | null;
}

export interface HookCampaign {
  id: string;
  name: string;
}

/** The lead and campaign, plus contact details when `fields` is `contact`. */
export function buildHookPayload(lead: HookLead, campaign: HookCampaign, fields: HookFields, at: Date) {
  const leadData: Record<string, unknown> = { id: lead.id, email: lead.email };
  if (fields === 'contact') {
    const custom = lead.custom_data && typeof lead.custom_data === 'object' ? lead.custom_data : {};
    leadData.name = text(lead.name, 200);
    leadData.company = text(custom.company, 200);
    leadData.custom_data = Object.fromEntries(Object.entries(custom).map(([k, v]) => [k.slice(0, 64), text(v, 500)]));
  }
  return {
    event: 'pre_send',
    version: HOOK_CONTRACT_VERSION,
    timestamp: at.toISOString(),
    lead: leadData,
    campaign: { id: campaign.id, name: text(campaign.name, 200) },
  };
}

/** `v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`. */
export function signHookBody(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function retryAfter(value: unknown): number | null {
  const seconds = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(seconds * 1000, MAX_HOLD_RETRY_MS);
}

/** Quickly's parse_response, error texts included. */
export function parseHookResponse(status: number, body: string): HookDecision {
  if (status !== 200) return decision('error', { error: `HTTP ${status}` });
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return decision('error', { error: 'response was not JSON' });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return decision('error', { error: 'response was not a JSON object' });
  const o = data as Record<string, unknown>;
  const d = String(o.decision ?? '').trim().toLowerCase();
  if (!ANSWERS.includes(d)) return decision('error', { error: `unknown decision '${d}'` });
  return decision(d as HookAnswer, {
    reason: text(o.reason, TEXT_LIMIT),
    reference: text(o.reference, 120),
    retryAfterMs: d === 'hold' ? retryAfter(o.retry_after_seconds) : null,
  });
}

/** One POST to the hook. Never throws: a failure is the decision `error`. */
export async function askHook(config: HookConfig, payload: ReturnType<typeof buildHookPayload>, at: Date = new Date()): Promise<HookDecision> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': `MailCRM-PreSendHook/${HOOK_CONTRACT_VERSION}`,
    'x-mailcrm-event': 'pre_send',
    'x-mailcrm-timestamp': timestamp,
  };
  if (config.secret) headers['x-mailcrm-signature'] = signHookBody(config.secret, timestamp, body);
  try {
    const res = await safePost(config.url, body, { headers, timeoutMs: HOOK_TIMEOUT_MS, allowLoopback: true });
    return parseHookResponse(res.status, res.body.toString('utf8'));
  } catch (err) {
    if (isSafeFetchError(err)) {
      if (err.code === 'TIMEOUT') return decision('error', { error: `no answer within ${HOOK_TIMEOUT_MS / 1000}s` });
      if (err.code === 'BLOCKED' || err.code === 'BAD_URL') return decision('error', { error: `target not allowed: ${err.message}` });
      return decision('error', { error: `request failed: ${err.code}` });
    }
    return decision('error', { error: `request failed: ${(err as Error)?.name ?? 'Error'}` });
  }
}

// ---- The decision kept on the lead ----

/** A recent answer from the same hook host: allow and deny for 30 days, hold until its retry time. */
export function cachedDecision(stored: unknown, config: Pick<HookConfig, 'url'>, now: Date): HookDecision | null {
  if (!stored || typeof stored !== 'object') return null;
  const s = stored as Partial<StoredCheck>;
  if (s.host !== hostOf(config.url) || !s.decision || !ANSWERS.includes(s.decision)) return null;
  const checkedAt = s.checkedAt ? Date.parse(s.checkedAt) : NaN;
  if (!Number.isFinite(checkedAt)) return null;
  if (s.decision === 'hold') {
    const retryAt = s.retryAt ? Date.parse(s.retryAt) : NaN;
    if (!Number.isFinite(retryAt) || now.getTime() >= retryAt) return null;
  } else if (now.getTime() - checkedAt > DECISION_TTL_MS) {
    return null;
  }
  return decision(s.decision as HookAnswer, { reason: s.reason ?? '', reference: s.reference ?? '', cached: true });
}

/** What to write on the lead. An error is recorded with the policy applied but is never reused. */
export function decisionRecord(config: Pick<HookConfig, 'url' | 'onError'>, result: HookDecision, now: Date): { decision: string; check: StoredCheck } {
  const retryAt = result.decision === 'hold' ? new Date(now.getTime() + (result.retryAfterMs ?? DEFAULT_HOLD_RETRY_MS)).toISOString() : null;
  return {
    decision: result.decision === 'error' ? `error_${config.onError}` : result.decision,
    check: {
      decision: result.decision,
      reason: result.reason || null,
      reference: result.reference || null,
      error: result.error || null,
      checkedAt: now.toISOString(),
      retryAt,
      host: hostOf(config.url),
    },
  };
}

/**
 * Ask the hook and keep the answer on the lead, in its own statement, so it survives whatever
 * happens to the send. Called OUTSIDE the send transaction: the request can take 3 seconds.
 */
export async function askAndRecord(config: HookConfig, lead: HookLead, campaign: HookCampaign, now: Date): Promise<HookDecision> {
  const result = await askHook(config, buildHookPayload(lead, campaign, config.fields, new Date()));
  const rec = decisionRecord(config, result, now);
  await exec(`update mailcrm_lead set pre_send_decision = $2, pre_send_check = $3::jsonb, updated_at = now() where id = $1`, [
    lead.id,
    rec.decision,
    JSON.stringify(rec.check),
  ]);
  return result;
}
