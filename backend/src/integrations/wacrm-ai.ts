import { env } from '../config/env';
import { logger } from '../config/logger';
import { DEFAULT_REST_MS, isResting, restMsFrom, restProvider, restingUntilMs, type AiProviderId } from '../lib/ai-rest';

/**
 * The models behind WACRM's AI auto-reply (docs/wacrm.md §6a, client 2026-12-15).
 *
 * GROQ FIRST, THEN GOOGLE AI (owner, 2026-12-15). Groq, with the key and model the platform already
 * holds for the admin store autofill (AUTOFILL_API_KEY, AUTOFILL_MODEL), as MailCRM's reply classifier
 * does. Its free tier allows gpt-oss-120b 100 requests a day and 8,000 tokens a minute, shared with the
 * autofill and the classifier; on 2026-12-15 the daily limit ran out and no store was answered. So when
 * Groq is limited (429), down (5xx), times out or can't be reached, the same prompt goes to Google AI
 * Studio's Gemini (GEMINI_API_KEY, GEMINI_MODEL), and Groq is skipped until the wait it named has passed
 * (lib/ai-rest.ts, shared with the classifier). Either key alone is enough. AUTOFILL_ENABLED gates neither.
 *
 * NEVER throws. A failure says whether it is worth asking again:
 *   - BUSY: every configured provider is limited, down or resting. The auto-reply gives the message
 *     back and asks again on a later pass.
 *   - not busy: a provider REFUSED the call (a bad key, a malformed request, a blocked prompt) or
 *     answered with no text. Asking again would get the same, so that message is left for a person.
 *     A refusal doesn't fall through to the next provider: a broken setup should show, not quietly
 *     spend Gemini's small free quota.
 * The keys travel in headers, never in a log line.
 *
 * The addresses are fixed, like the other callers' (chatbot.ts, store-copy.ts, providers.ts): no env
 * setting (client 2026-12-15). scripts/smoke-wacrm.mjs reaches its stand-in models by starting the API
 * with scripts/smoke-groq-standin.mjs preloaded, which redirects both addresses on its own machine.
 */
const GROQ_BASE = 'https://api.groq.com/openai/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** gpt-oss spends part of this on its reasoning, so it is well above the reply's own length. */
const MAX_OUTPUT_TOKENS = 1_500;
/** Gemini's cap; Flash-Lite doesn't think by default, so this is the reply's own room. */
const GEMINI_MAX_OUTPUT_TOKENS = 2_048;
const isReasoningModel = (model: string) => /gpt-oss/i.test(model);

export type WacrmAiAnswer = { ok: true; text: string; provider: AiProviderId } | { ok: false; busy: boolean };

export interface WacrmAi {
  /** At least one provider has its key and model (AUTOFILL_* for Groq, GEMINI_* for Google AI). */
  readonly configured: boolean;
  /**
   * The model's raw answer (a JSON object as text), or why there is none. `only` asks one provider and
   * ignores its rest (the live eval, scripts/eval-wacrm-auto-reply.ts).
   */
  complete(prompt: { system: string; user: string }, opts?: { only?: AiProviderId }): Promise<WacrmAiAnswer>;
}

type Attempt = { ok: true; text: string } | { ok: false; busy: boolean; restMs?: number };

const groqConfigured = () => env.AUTOFILL_API_KEY.trim() !== '' && env.AUTOFILL_MODEL.trim() !== '';
const geminiConfigured = () => env.GEMINI_API_KEY.trim() !== '' && env.GEMINI_MODEL.trim() !== '';

async function askGroq(system: string, user: string): Promise<Attempt> {
  const model = env.AUTOFILL_MODEL.trim();
  let res: Response;
  try {
    res = await fetch(`${GROQ_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.AUTOFILL_API_KEY.trim()}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0,
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        ...(isReasoningModel(model) ? { reasoning_effort: 'low' } : {}),
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(env.AUTOFILL_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn({ provider: 'groq', reason: (err as Error)?.name ?? 'error' }, 'WACRM AI auto-reply: the model did not answer (timeout or network)');
    // Rest it a minute, so the next messages don't each wait out the timeout before the fallback.
    return { ok: false, busy: true, restMs: DEFAULT_REST_MS };
  }
  const json = (await res.json().catch(() => null)) as { error?: { message?: string }; choices?: { message?: { content?: unknown } }[] } | null;
  if (!res.ok) {
    const busy = res.status === 429 || res.status >= 500;
    const message = json?.error?.message ?? null;
    logger.warn(
      { provider: 'groq', status: res.status, error: message },
      busy ? 'WACRM AI auto-reply: the model is busy or down' : 'WACRM AI auto-reply: the model refused the call',
    );
    return busy ? { ok: false, busy, restMs: restMsFrom({ retryAfterHeader: res.headers.get('retry-after'), message }) } : { ok: false, busy };
  }
  const content = json?.choices?.[0]?.message?.content;
  return typeof content === 'string' && content.trim() ? { ok: true, text: content } : { ok: false, busy: false };
}

interface GeminiResponse {
  error?: { message?: string; details?: { '@type'?: string; retryDelay?: string }[] };
  promptFeedback?: { blockReason?: string };
  candidates?: { content?: { parts?: { text?: unknown; thought?: boolean }[] }; finishReason?: string }[];
}

async function askGemini(system: string, user: string): Promise<Attempt> {
  const model = env.GEMINI_MODEL.trim().replace(/^models\//, '');
  let res: Response;
  try {
    res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY.trim() },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0, maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(env.AUTOFILL_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn({ provider: 'gemini', reason: (err as Error)?.name ?? 'error' }, 'WACRM AI auto-reply: the model did not answer (timeout or network)');
    // Rest it a minute, so the next messages don't each wait out the timeout before the fallback.
    return { ok: false, busy: true, restMs: DEFAULT_REST_MS };
  }
  const json = (await res.json().catch(() => null)) as GeminiResponse | null;
  if (!res.ok) {
    const busy = res.status === 429 || res.status >= 500;
    const message = json?.error?.message ?? null;
    logger.warn(
      { provider: 'gemini', status: res.status, error: message },
      busy ? 'WACRM AI auto-reply: the model is busy or down' : 'WACRM AI auto-reply: the model refused the call',
    );
    if (!busy) return { ok: false, busy };
    const retryDelay = json?.error?.details?.find((d) => d?.retryDelay)?.retryDelay ?? null;
    return { ok: false, busy, restMs: restMsFrom({ retryAfterHeader: res.headers.get('retry-after'), message, retryDelay }) };
  }
  if (json?.promptFeedback?.blockReason) {
    logger.warn({ provider: 'gemini', blockReason: json.promptFeedback.blockReason }, 'WACRM AI auto-reply: the prompt was blocked');
    return { ok: false, busy: false };
  }
  // A thinking model may return its reasoning as `thought` parts; only the answer counts.
  const parts = json?.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((p) => !p?.thought)
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('');
  return text.trim() ? { ok: true, text } : { ok: false, busy: false };
}

const PROVIDERS: { id: AiProviderId; configured: () => boolean; ask: (system: string, user: string) => Promise<Attempt> }[] = [
  { id: 'groq', configured: groqConfigured, ask: askGroq },
  { id: 'gemini', configured: geminiConfigured, ask: askGemini },
];

export const wacrmAi: WacrmAi = {
  get configured() {
    return groqConfigured() || geminiConfigured();
  },

  async complete({ system, user }, opts = {}) {
    const order = PROVIDERS.filter((p) => p.configured() && (!opts.only || p.id === opts.only));
    if (!order.length) return { ok: false, busy: false };
    for (const p of order) {
      if (!opts.only && isResting(p.id)) continue;
      const a = await p.ask(system, user);
      if (a.ok) return { ok: true, text: a.text, provider: p.id };
      if (!a.busy) return { ok: false, busy: false };
      if (a.restMs !== undefined) restProvider(p.id, a.restMs);
      const next = order[order.indexOf(p) + 1];
      if (next) logger.info({ from: p.id, to: next.id, restingUntil: restingUntilMs(p.id) }, 'WACRM AI auto-reply: asking the next provider');
    }
    return { ok: false, busy: true };
  },
};
