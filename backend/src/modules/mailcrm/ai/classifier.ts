import { env } from '../../../config/env';
import { logger } from '../../../config/logger';
import { Errors } from '../../../domain/errors';
import { many, one, transaction } from '../../../db/pool';
import { emitMailcrmEvent, type MailcrmEvent } from '../events';
import { enqueueJob, registerJob } from '../jobs';
import { requestReserveLeads } from '../queue/requests';
import { publishUnibox } from '../unibox/broker';
import { onLeadReplyDetected } from '../unibox/inbound';
import { credentialFingerprint, getSetting, setSetting, SETTING } from '../settings.service';
import { isResting, restMsFrom, restProvider, type AiProviderId } from '../../../lib/ai-rest';
import { AiProviderError, chatCompletion, providerErrorText, providerOf, type AiCredentials, type ChatRequest } from './providers';

/**
 * AI features (Quickly's ai_classifier.py; docs/mailcrm.md §AI). There is one feature today: the
 * reply classifier, which reads a lead's reply and labels it.
 *
 * The provider, model and key come from the backend env, never from Settings (owner, 2026-12-11):
 * the Groq key the platform already holds for the admin store autofill, AUTOFILL_API_KEY, with
 * AUTOFILL_MODEL. Settings only switches a feature on or off and tests the connection. The feature's
 * own switch is what turns it on: AUTOFILL_ENABLED is the store autofill's switch, and the two must
 * not drive each other. Quickly had a provider picker and a typed key per feature; MailCRM had them
 * too until this change, and a key saved then is no longer read (the next save drops it).
 *
 * Switching on needs a passed connection test of the env settings, and runs one when the last pass
 * was for other settings (the env changed since) or there was none. The settings that passed are
 * remembered as a keyed fingerprint, so a changed AUTOFILL_MODEL or key reads as "not tested" until
 * the next test.
 *
 * GOOGLE AI AS THE FALLBACK (owner, 2026-12-15; docs/mailcrm.md §5D.1). Groq's free tier allows 100
 * requests a day, shared with WACRM's AI auto-reply and the store autofill. So the classifier asks
 * Groq first and Gemini (GEMINI_API_KEY, GEMINI_MODEL; providers.ts's `gemini` kind) when Groq is
 * limited (429), down (5xx), times out or can't be reached; Groq is then skipped until the wait it named
 * has passed (lib/ai-rest.ts, shared with WACRM). A refusal (a bad key or model) doesn't fall through:
 * it is recorded, as before. Either key alone is enough. The connection test tries each, and switching
 * on needs one to work, so a Groq at its daily limit doesn't stop it.
 */

/** Where the classifier's settings come from: shown in Settings, Health and the errors below. */
export const AI_ENV = { provider: 'groq', keyVar: 'AUTOFILL_API_KEY', modelVar: 'AUTOFILL_MODEL' } as const;
/** The fallback when Groq is limited (2026-12-15). */
export const AI_FALLBACK_ENV = { provider: 'gemini', keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL' } as const;

/** The providers to ask, in order: Groq, then Gemini; each only when its key and model are set. */
export function envAiChain(): AiCredentials[] {
  const chain: AiCredentials[] = [];
  const groqKey = env.AUTOFILL_API_KEY.trim();
  const groqModel = env.AUTOFILL_MODEL.trim();
  if (groqKey && groqModel) chain.push({ provider: AI_ENV.provider, model: groqModel, apiKey: groqKey, endpoint: '' });
  const geminiKey = env.GEMINI_API_KEY.trim();
  const geminiModel = env.GEMINI_MODEL.trim();
  if (geminiKey && geminiModel) chain.push({ provider: AI_FALLBACK_ENV.provider, model: geminiModel, apiKey: geminiKey, endpoint: '' });
  return chain;
}

/** The first provider to ask (Groq, else Gemini), or null while neither key is set. */
export function envAiCredentials(): AiCredentials | null {
  return envAiChain()[0] ?? null;
}

/** The rest map's name for a provider (lib/ai-rest.ts), shared with WACRM's auto-reply. */
const restId = (c: AiCredentials): AiProviderId | null => (c.provider === 'groq' ? 'groq' : c.provider === 'gemini' ? 'gemini' : null);

/** A refusal that means "limited or down, ask someone else": a rate limit, a 5xx, a timeout, no network. */
function isLimitError(err: unknown): err is AiProviderError {
  return err instanceof AiProviderError && ['RateLimitError', 'InternalServerError', 'APITimeoutError', 'APIConnectionError'].includes(err.name);
}

export const AI_FEATURES = [
  {
    id: 'reply_classifier',
    label: 'Reply Interest Classifier',
    description:
      "Classifies lead replies as 'interested', 'not_interested', 'unsubscribed', 'out_of_office', 'wrong_person', or 'auto_reply' " +
      "based on the original email sent and the lead's reply. Unsubscribe and wrong-person results set per-campaign enrollment and " +
      'clear remaining queue slots; not_interested and out_of_office set interest and clear slots; auto_reply only sets interest.',
  },
] as const;
export type AiFeatureId = (typeof AI_FEATURES)[number]['id'];

export const AI_CLASSIFY_JOB = 'ai_classify_reply';
const ERROR_FEATURE = 'ai_reply_classifier';

/**
 * What Settings keeps per feature. Rows saved before 2026-12-11 also hold `provider`, `model`, a
 * sealed `apiKey`, `endpoint` and `tested`: nothing reads them, and `writeFeature` drops them.
 */
interface StoredAiFeature {
  enabled?: boolean;
  /** Fingerprint of the env settings that last passed a test. */
  testedFp?: string;
  lastError?: string;
  lastErrorAt?: string | null;
}

export function featureMeta(id: string) {
  const f = AI_FEATURES.find((x) => x.id === id);
  if (!f) throw Errors.notFound(`Unknown AI feature: ${id}`);
  return f;
}

const settingKey = (id: string) => `${SETTING.ai}:${id}`;

async function readFeature(id: string): Promise<StoredAiFeature> {
  const v = await getSetting<StoredAiFeature | null>(settingKey(id), null);
  return v && typeof v === 'object' ? v : {};
}

/** Only the fields this version keeps, so a pre-2026-12-11 row loses its saved provider and key. */
const writeFeature = (id: string, v: StoredAiFeature) =>
  setSetting(settingKey(id), { enabled: v.enabled === true, testedFp: v.testedFp ?? '', lastError: v.lastError ?? '', lastErrorAt: v.lastErrorAt ?? null });

/** Over every provider in the chain; with Groq alone it is the fingerprint stored before 2026-12-15. */
const fingerprint = (id: string, chain: AiCredentials[]) =>
  credentialFingerprint(['ai', id, ...chain.flatMap((c) => [c.provider, c.model, c.apiKey, c.endpoint])]);

/** Whether the env's current settings are the ones that last passed a test. */
async function envTested(id: string, s: StoredAiFeature, chain: AiCredentials[]): Promise<boolean> {
  return chain.length > 0 && !!s.testedFp && s.testedFp === (await fingerprint(id, chain));
}

const NO_KEY =
  `Set ${AI_ENV.keyVar} (Groq) or ${AI_FALLBACK_ENV.keyVar} (Google AI) in the backend env and restart the backend: ` +
  'the AI providers and their keys come from there.';

// ---- Settings → AI ----

/** The key itself never leaves the server, masked or not: only whether the env has one. */
export async function aiFeatureView(id: string) {
  const meta = featureMeta(id);
  const s = await readFeature(id);
  const chain = envAiChain();
  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    enabled: s.enabled === true,
    provider: AI_ENV.provider,
    providerLabel: providerOf(AI_ENV.provider)?.label ?? AI_ENV.provider,
    model: env.AUTOFILL_MODEL.trim(),
    apiKeySet: env.AUTOFILL_API_KEY.trim() !== '',
    keyVar: AI_ENV.keyVar,
    modelVar: AI_ENV.modelVar,
    /** Asked when Groq is limited or down (2026-12-15). */
    fallback: {
      provider: AI_FALLBACK_ENV.provider,
      providerLabel: providerOf(AI_FALLBACK_ENV.provider)?.label ?? AI_FALLBACK_ENV.provider,
      model: env.GEMINI_MODEL.trim(),
      apiKeySet: env.GEMINI_API_KEY.trim() !== '',
      keyVar: AI_FALLBACK_ENV.keyVar,
      modelVar: AI_FALLBACK_ENV.modelVar,
    },
    connectionTested: await envTested(id, s, chain),
    lastError: s.lastError ?? '',
    lastErrorAt: s.lastErrorAt ?? null,
  };
}

export async function aiFeatureViews() {
  return Promise.all(AI_FEATURES.map((f) => aiFeatureView(f.id)));
}

export interface ProviderTest {
  provider: string;
  model: string;
  ok: boolean;
  error?: string;
}

/** One short prompt to one provider: ok, or its error with the key hidden. */
async function probeOne(c: AiCredentials): Promise<ProviderTest> {
  let text: string;
  try {
    text = await chatCompletion(c, { user: "Say 'Hello'" }, 30_000);
  } catch (err) {
    return { provider: c.provider, model: c.model, ok: false, error: providerErrorText(err, c.apiKey) };
  }
  return text.trim() ? { provider: c.provider, model: c.model, ok: true } : { provider: c.provider, model: c.model, ok: false, error: 'Empty response from model' };
}

/**
 * Every provider in the chain, each with the short prompt. Passes when one works: Groq at its daily
 * limit with Gemini working still classifies. The error names each provider when there are two.
 */
async function probe(chain: AiCredentials[]): Promise<{ ok: boolean; error?: string; providers: ProviderTest[] }> {
  const providers: ProviderTest[] = [];
  for (const c of chain) providers.push(await probeOne(c));
  if (providers.some((p) => p.ok)) return { ok: true, providers };
  const label = (p: ProviderTest) => providerOf(p.provider)?.label ?? p.provider;
  const error = providers.length === 1 ? providers[0]!.error! : providers.map((p) => `${label(p)}: ${p.error}`).join('; ');
  return { ok: false, error, providers };
}

/**
 * The on switch, the only setting left. Switching on runs the connection test first unless the
 * env's settings already passed one, and refuses with the provider's error when it fails, so the
 * classifier is never on with a key that doesn't work. Switching off never calls the provider.
 */
export async function saveAiFeature(id: string, input: { enabled: boolean }) {
  featureMeta(id);
  const stored = await readFeature(id);
  if (!input.enabled) {
    await writeFeature(id, { ...stored, enabled: false });
    return { ok: true, feature: await aiFeatureView(id) };
  }
  const chain = envAiChain();
  if (!chain.length) throw Errors.validation(NO_KEY, [{ field: 'enabled', message: `Neither ${AI_ENV.keyVar} nor ${AI_FALLBACK_ENV.keyVar} is set` }]);
  let testedFp = stored.testedFp;
  if (!(await envTested(id, stored, chain))) {
    const r = await probe(chain);
    if (!r.ok) throw Errors.validation(`The connection test failed: ${r.error}`, [{ field: 'enabled', message: r.error ?? '' }]);
    testedFp = await fingerprint(id, chain);
  }
  await writeFeature(id, { ...stored, enabled: true, testedFp, lastError: '', lastErrorAt: null });
  return { ok: true, feature: await aiFeatureView(id) };
}

/** "Test connection": one short prompt to each provider in the env (Groq, then Gemini). */
export async function verifyAiFeature(
  id: string,
): Promise<{ ok: boolean; error?: string; connectionTested: boolean; providers: ProviderTest[] }> {
  featureMeta(id);
  const stored = await readFeature(id);
  const chain = envAiChain();
  if (!chain.length) return { ok: false, error: NO_KEY, connectionTested: false, providers: [] };
  const r = await probe(chain);
  if (!r.ok) return { ok: false, error: r.error, connectionTested: await envTested(id, stored, chain), providers: r.providers };
  await writeFeature(id, { ...stored, testedFp: await fingerprint(id, chain), lastError: '', lastErrorAt: null });
  return { ok: true, connectionTested: true, providers: r.providers };
}

/** Health → AI features. */
export async function aiHealth() {
  const chain = envAiChain();
  return Promise.all(
    AI_FEATURES.map(async (f) => {
      const s = await readFeature(f.id);
      return {
        id: f.id,
        label: f.label,
        enabled: s.enabled === true,
        apiKeySet: env.AUTOFILL_API_KEY.trim() !== '',
        fallbackKeySet: env.GEMINI_API_KEY.trim() !== '',
        connectionTested: await envTested(f.id, s, chain),
        lastError: s.lastError ?? '',
        lastErrorAt: s.lastErrorAt ?? null,
      };
    }),
  );
}

/** The first provider to classify with, or null unless the feature is on and the env has a key. */
export async function activeFeatureCredentials(id: AiFeatureId): Promise<AiCredentials | null> {
  const s = await readFeature(id);
  return s.enabled === true ? envAiCredentials() : null;
}

/** Every provider to classify with, in order, or null unless the feature is on and the env has a key. */
export async function activeFeatureChain(id: AiFeatureId): Promise<AiCredentials[] | null> {
  const s = await readFeature(id);
  const chain = envAiChain();
  return s.enabled === true && chain.length ? chain : null;
}

// ---- The call ----

/** Models that refuse a temperature are remembered (Quickly kept one setting per model). */
export async function completeWithTemperatureRetry(c: AiCredentials, req: ChatRequest): Promise<string> {
  const id = `${c.provider}:${c.model}`;
  const refused = await getSetting<string[]>(SETTING.aiNoTemperature, []);
  const withTemp = req.temperature !== undefined && !refused.includes(id);
  try {
    return await chatCompletion(c, withTemp ? req : { ...req, temperature: undefined });
  } catch (err) {
    const msg = String((err as Error)?.message ?? '').toLowerCase();
    if (withTemp && msg.includes('temperature') && (msg.includes('unsupported') || msg.includes('does not support') || msg.includes('not supported'))) {
      await setSetting(SETTING.aiNoTemperature, [...new Set([...refused, id])].slice(-200));
      return chatCompletion(c, { ...req, temperature: undefined });
    }
    throw err;
  }
}

// ---- The reply classifier ----

/** Quickly's system prompt, word for word (ai_classifier.py). */
export const REPLY_CLASSIFIER_SYSTEM_PROMPT = `You are an email reply classifier for a cold-email outreach tool.

You will be given the conversation thread (original email + any follow-ups) with
timestamps, followed by the lead's latest reply.  Using all of this context,
classify the lead's reply as one of:

  - "interested"     — the lead shows positive engagement: wants more info,
                       schedules a call, asks questions about the offer, etc.
  - "not_interested" — the lead declines or gives a negative/neutral response
                       with no intent to engage, but does NOT explicitly ask to
                       be removed from mailings.
  - "unsubscribed"   — the lead explicitly requests to be removed, unsubscribed,
                       or asks to stop receiving emails (e.g. "unsubscribe",
                       "remove me", "stop emailing me", "take me off your list").
  - "out_of_office"  — the reply is an automatic out-of-office/vacation autoresponder.
  - "wrong_person"   — the lead indicates they are not the right contact (e.g.
                       "you have the wrong person", "I don't handle this", etc.).
  - "auto_reply"     — the reply is a generic automated acknowledgement that is NOT
                       an out-of-office (e.g. ticket confirmation, CRM auto-reply).

Respond with ONLY one of these exact values:
  interested  |  not_interested  |  unsubscribed  |  out_of_office  |  wrong_person  |  auto_reply
Do NOT include any other text, explanation, or punctuation.
`;

export const REPLY_LABELS = ['interested', 'not_interested', 'unsubscribed', 'out_of_office', 'wrong_person', 'auto_reply'] as const;
export type ReplyLabel = (typeof REPLY_LABELS)[number];

export interface ThreadMessage {
  from: string;
  timestamp: string;
  body: string;
}

/** The user message, laid out exactly as Quickly's. */
export function buildClassifierInput(i: { threadMessages?: ThreadMessage[]; emailSubject?: string; emailBody?: string; replyText: string }): string {
  const parts: string[] = [];
  if (i.threadMessages?.length) {
    parts.push('=== CONVERSATION THREAD ===');
    for (const m of i.threadMessages) {
      parts.push(`--- ${m.timestamp ? `[${m.timestamp}] ${m.from}` : m.from} ---`);
      parts.push((m.body ?? '').slice(0, 1500));
      parts.push('');
    }
  } else if (i.emailSubject || i.emailBody) {
    parts.push('=== ORIGINAL EMAIL SENT ===');
    if (i.emailSubject) parts.push(`Subject: ${i.emailSubject}`);
    if (i.emailBody) parts.push(i.emailBody.slice(0, 2000));
    parts.push('');
  }
  parts.push("=== LEAD'S LATEST REPLY ===");
  parts.push(i.replyText.slice(0, 4000));
  return parts.join('\n');
}

/**
 * The label in a model's answer, checked in Quickly's order (the two-word labels before
 * "interested", which they contain). Also accepted: spaces or hyphens for the underscores ("not
 * interested") and "uninterested". A `<think>` block some reasoning models put first is skipped.
 */
export function parseClassifierLabel(raw: string): ReplyLabel | null {
  const s = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (s.includes('not_interested') || s.includes('uninterested')) return 'not_interested';
  if (s.includes('unsubscribed')) return 'unsubscribed';
  if (s.includes('out_of_office')) return 'out_of_office';
  if (s.includes('wrong_person')) return 'wrong_person';
  if (s.includes('auto_reply')) return 'auto_reply';
  if (s.includes('interested')) return 'interested';
  return null;
}

const stripTags = (html: string) => html.replace(/<[^>]+>/g, ' ');
const utcStamp = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

interface ClassifyPayload {
  leadId: string;
  leadEmail: string;
  leadName: string;
  campaignIds: string[];
  replyText: string;
  /** The Unibox thread (mailcrm_thread.id). */
  threadId: string;
  /** Its key, which campaign emails carry as `thread_id`. */
  threadKey: string;
  mailboxId: string;
}

/** The thread (its last 50 messages, oldest first), else the first campaign email in it. */
async function classifierContext(p: ClassifyPayload): Promise<{ threadMessages?: ThreadMessage[]; emailSubject?: string; emailBody?: string }> {
  const rows = await many<{ from_name: string; from_address: string; internal_date: Date; body_text: string | null; body_html: string | null; snippet: string }>(
    `select from_name, from_address, internal_date, body_text, body_html, snippet
       from mailcrm_message where thread_id = $1 order by internal_date desc, created_at desc limit 50`,
    [p.threadId],
  );
  if (rows.length) {
    return {
      threadMessages: rows.reverse().map((r) => ({
        from: r.from_name ? `${r.from_name} <${r.from_address}>` : r.from_address,
        timestamp: utcStamp(new Date(r.internal_date)),
        body: r.body_text || (r.body_html ? stripTags(r.body_html) : '') || r.snippet,
      })),
    };
  }
  if (p.threadKey) {
    const log = await one<{ subject: string; body: string; is_html: boolean }>(
      `select subject, body, is_html from mailcrm_email_log where thread_id = $1 and lead_id = $2 order by sent_at asc limit 1`,
      [p.threadKey, p.leadId],
    );
    if (log) return { emailSubject: log.subject, emailBody: log.is_html ? stripTags(log.body) : log.body };
  }
  return {};
}

async function recordFeatureError(id: AiFeatureId, text: string): Promise<void> {
  const s = await readFeature(id);
  await writeFeature(id, { ...s, lastError: text, lastErrorAt: new Date().toISOString() });
}

/** Enrollments that already ended this way are left alone: a bounce or an unsubscribe says more. */
const KEEP_STATUS: readonly string[] = ['bounced', 'unsubscribed'];

/**
 * Quickly's effects: unsubscribed / wrong_person end the enrollment (interest cleared); the other
 * labels set the interest. Per campaign the reply belongs to, then a re-plan of those
 * enrollments only, then `lead.<label>` per campaign. `lead.status_changed` is fired too when an
 * enrollment ended (Quickly did not).
 */
export async function applyClassification(p: Pick<ClassifyPayload, 'leadId' | 'leadEmail' | 'leadName' | 'campaignIds' | 'replyText'>, label: ReplyLabel): Promise<void> {
  const touched: { campaignId: string; clId: string }[] = [];
  const ended: { campaignId: string; from: string }[] = [];
  const campaignIds = [...new Set(p.campaignIds)];
  await transaction(async (db) => {
    for (const campaignId of campaignIds) {
      const { rows } = await db.query<{ id: string; enrollment_status: string }>(
        'select id, enrollment_status from mailcrm_campaign_lead where lead_id = $1 and campaign_id = $2 for update',
        [p.leadId, campaignId],
      );
      const cl = rows[0];
      if (!cl) continue;
      touched.push({ campaignId, clId: cl.id });
      if (label === 'unsubscribed' || label === 'wrong_person') {
        if (!KEEP_STATUS.includes(cl.enrollment_status)) {
          await db.query('update mailcrm_campaign_lead set enrollment_status = $2, interest_status = null, updated_at = now() where id = $1', [cl.id, label]);
          await db.query('delete from mailcrm_queue_slot where campaign_lead_id = $1', [cl.id]);
          if (cl.enrollment_status !== label) ended.push({ campaignId, from: cl.enrollment_status });
        }
      } else {
        await db.query('update mailcrm_campaign_lead set interest_status = $2, updated_at = now() where id = $1', [cl.id, label]);
      }
      await db.query('update mailcrm_lead_reply set ai_label = $3 where lead_id = $1 and campaign_id = $2', [p.leadId, campaignId, label]);
    }
  });
  for (const t of touched) await requestReserveLeads(t.campaignId, [t.clId]);
  for (const campaignId of campaignIds) {
    await emitMailcrmEvent(`lead.${label}` as MailcrmEvent, {
      lead_id: p.leadId,
      lead_email: p.leadEmail,
      lead_name: p.leadName,
      campaign_id: campaignId,
      classification: label,
      reply_snippet: p.replyText.slice(0, 500),
    });
  }
  for (const e of ended) {
    await emitMailcrmEvent('lead.status_changed', {
      lead_id: p.leadId,
      lead_email: p.leadEmail,
      campaign_id: e.campaignId,
      old_enrollment_status: e.from,
      new_enrollment_status: label,
      reason: `AI reply classifier: ${label}`,
    });
  }
}

/**
 * One reply. Groq first, Gemini when Groq is limited or down (a resting provider is skipped). When no
 * provider answers, the failure is recorded (last error, `feature.error`) and the job ends: the reply
 * itself was already handled, so there is nothing to retry. Quickly did the same.
 */
export async function handleClassifyJob(p: ClassifyPayload): Promise<void> {
  const chain = await activeFeatureChain('reply_classifier');
  if (!chain) return;
  const context = await classifierContext(p);
  const req = { system: REPLY_CLASSIFIER_SYSTEM_PROMPT, user: buildClassifierInput({ ...context, replyText: p.replyText }), temperature: 0 };
  let raw: string | null = null;
  let used: AiCredentials | null = null;
  const errors: string[] = [];
  for (const c of chain) {
    const rid = restId(c);
    if (rid && isResting(rid)) {
      errors.push(`${providerOf(c.provider)?.label ?? c.provider}: resting after its rate limit`);
      continue;
    }
    try {
      raw = await completeWithTemperatureRetry(c, req);
      used = c;
      break;
    } catch (err) {
      const text = providerErrorText(err, c.apiKey);
      errors.push(chain.length > 1 ? `${providerOf(c.provider)?.label ?? c.provider}: ${text}` : text);
      if (!isLimitError(err)) break;
      if (rid) restProvider(rid, restMsFrom({ retryAfterHeader: err.retryAfter, message: err.message }));
      logger.info({ provider: c.provider, model: c.model, err: text }, 'MailCRM AI reply classifier: provider limited or down, asking the next');
    }
  }
  if (raw === null || !used) {
    const text = errors.join('; ').slice(0, 500) || 'No AI provider is available';
    logger.warn({ providers: chain.map((c) => c.provider), err: text }, 'MailCRM AI reply classification failed');
    await recordFeatureError('reply_classifier', text);
    await emitMailcrmEvent('feature.error', { feature: ERROR_FEATURE, label: featureMeta('reply_classifier').label, error: text });
    return;
  }
  const c = used;
  const label = parseClassifierLabel(raw);
  if (!label) {
    logger.warn({ provider: c.provider, model: c.model, output: raw.slice(0, 80) }, 'MailCRM AI reply classifier returned an unexpected answer');
    return;
  }
  await applyClassification(p, label);
  const s = await readFeature('reply_classifier');
  if (s.lastError) await writeFeature('reply_classifier', { ...s, lastError: '', lastErrorAt: null });
  publishUnibox({ type: 'unibox.thread.updated', threadId: p.threadId, mailboxId: p.mailboxId });
  logger.info({ leadId: p.leadId, label, provider: c.provider }, 'MailCRM AI classified a reply');
}

registerJob(AI_CLASSIFY_JOB, (payload: ClassifyPayload) => handleClassifyJob(payload), { maxAttempts: 2 });

// Runs right after the reply is committed, inside the sync: only queue the work.
onLeadReplyDetected(async (r) => {
  if (!(await activeFeatureCredentials('reply_classifier'))) return;
  await enqueueJob(AI_CLASSIFY_JOB, {
    leadId: r.leadId,
    leadEmail: r.leadEmail,
    leadName: r.leadName,
    campaignIds: r.campaignIds,
    replyText: r.replyText.slice(0, 4000),
    threadId: r.threadId,
    threadKey: r.threadKey,
    mailboxId: r.mailboxId,
  } satisfies ClassifyPayload as unknown as Record<string, unknown>);
});
