/**
 * When an AI provider should be left alone (owner, 2026-12-15; docs/wacrm.md §6a). WACRM's AI auto-reply
 * and MailCRM's reply classifier ask Groq first and Google AI (Gemini) when Groq is limited or down. A
 * limited provider is skipped until the wait it named has passed, so a used-up daily quota doesn't cost
 * a refused call (and a minute's delay) on every message.
 *
 * One map per process: both features share Groq's quota (the same AUTOFILL_API_KEY), so they share what
 * is known about it. The backend runs one replica (CLAUDE.md §9). A restart forgets it, which costs one
 * refused call. Import-free, so it is plain to test.
 */

export type AiProviderId = 'groq' | 'gemini';

/** No wait named: a minute, as the auto-reply's own busy rest. */
export const DEFAULT_REST_MS = 60_000;
/** Never less: a few seconds' wait isn't worth a provider switch back and forth on every message. */
export const MIN_REST_MS = 5_000;
/** Never more than a day: a daily limit names at most that, and a bad parse must not strand a provider. */
export const MAX_REST_MS = 24 * 60 * 60_000;

const clamp = (ms: number) => Math.min(MAX_REST_MS, Math.max(MIN_REST_MS, Math.round(ms)));

/** "14m24.5s", "2.78s", "727.5ms", "1h2m", "37s" → milliseconds; null when there is no duration. */
export function parseDurationMs(text: string): number | null {
  const re = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)(?![a-z])/gi;
  let total = 0;
  let found = false;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    total += unit === 'h' ? n * 3_600_000 : unit === 'm' ? n * 60_000 : unit === 's' ? n * 1_000 : n;
    found = true;
  }
  return found ? total : null;
}

/**
 * How long to rest a provider that refused for a limit:
 *  - Groq's `retry-after` header (seconds), else
 *  - the wait in its message ("Please try again in 14m24.5s", Groq; "Please retry in 37.2s", Gemini), else
 *  - Gemini's RetryInfo `retryDelay` ("37s"), else
 *  - DEFAULT_REST_MS.
 * Always within MIN_REST_MS–MAX_REST_MS.
 */
export function restMsFrom(input: { retryAfterHeader?: string | null; message?: string | null; retryDelay?: string | null }): number {
  const header = (input.retryAfterHeader ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(header)) return clamp(Number(header) * 1_000);
  const msg = input.message ?? '';
  const named = /(?:try again|retry) in\s+([0-9hms.\s]+)/i.exec(msg);
  if (named) {
    const ms = parseDurationMs(named[1]!);
    if (ms !== null) return clamp(ms);
  }
  const delay = parseDurationMs(input.retryDelay ?? '');
  if (delay !== null) return clamp(delay);
  return DEFAULT_REST_MS;
}

const restingUntil = new Map<AiProviderId, number>();

/** Leaves `provider` alone for `ms` from `now`. A longer rest already set is kept. */
export function restProvider(provider: AiProviderId, ms: number, now = Date.now()): void {
  const until = now + clamp(ms);
  if ((restingUntil.get(provider) ?? 0) < until) restingUntil.set(provider, until);
}

/** Whether `provider` is still resting at `now`. */
export function isResting(provider: AiProviderId, now = Date.now()): boolean {
  return (restingUntil.get(provider) ?? 0) > now;
}

/** When `provider` rests until (ms since the epoch), or null. For logs. */
export function restingUntilMs(provider: AiProviderId): number | null {
  const v = restingUntil.get(provider);
  return v && v > Date.now() ? v : null;
}

export function resetRestsForTests(): void {
  restingUntil.clear();
}
