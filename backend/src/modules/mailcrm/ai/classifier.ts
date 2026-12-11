import { logger } from '../../../config/logger';
import { seal, unseal } from '../../../domain/customer-data';
import { Errors } from '../../../domain/errors';
import { many, one, transaction } from '../../../db/pool';
import { emitMailcrmEvent, type MailcrmEvent } from '../events';
import { enqueueJob, registerJob } from '../jobs';
import { requestReserveLeads } from '../queue/requests';
import { publishUnibox } from '../unibox/broker';
import { onLeadReplyDetected } from '../unibox/inbound';
import { credentialFingerprint, getSetting, setSetting, SETTING } from '../settings.service';
import {
  AI_PROVIDERS,
  chatCompletion,
  endpointProblem,
  listModels,
  providerErrorText,
  providerOf,
  type AiCredentials,
  type AiModel,
  type ChatRequest,
} from './providers';

/**
 * AI features (Quickly's ai_classifier.py; docs/mailcrm.md §AI). Each feature has its own
 * provider, model and key. There is one feature today: the reply classifier, which reads a lead's
 * reply and labels it.
 *
 * A feature can only be switched on with credentials that passed "Test connection". The
 * credentials that passed are remembered as a keyed fingerprint, not stored a second time, so the
 * owner can test before saving or save before testing. Quickly only allowed saving first. Saving
 * other credentials needs a new test. The key is stored sealed and never returned. It is shown
 * masked, the way Quickly showed it: the first and last two characters.
 */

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

interface StoredAiFeature {
  enabled?: boolean;
  provider?: string;
  model?: string;
  /** Sealed. */
  apiKey?: string;
  endpoint?: string;
  /** Whether the stored credentials passed a test. */
  tested?: boolean;
  /** Fingerprint of the credentials that last passed a test (maybe not the stored ones). */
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

const writeFeature = (id: string, v: StoredAiFeature) => setSetting(settingKey(id), v);

function unsealKey(v: string | undefined): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    logger.warn('MailCRM AI key could not be unsealed; it has to be saved again');
    return '';
  }
}

/** Quickly's _mask_secret: "sk***yz", or **** for a short value. */
export function maskSecret(v: string): string {
  if (!v) return '';
  if (v.length <= 4) return '****';
  return `${v.slice(0, 2)}***${v.slice(-2)}`;
}

const fingerprint = (id: string, c: AiCredentials) => credentialFingerprint(['ai', id, c.provider, c.model, c.apiKey, c.endpoint]);

function storedCredentials(s: StoredAiFeature): AiCredentials {
  return { provider: s.provider ?? '', model: s.model ?? '', apiKey: unsealKey(s.apiKey), endpoint: s.endpoint ?? '' };
}

// ---- Settings → AI ----

export async function aiFeatureView(id: string) {
  const meta = featureMeta(id);
  const s = await readFeature(id);
  const key = unsealKey(s.apiKey);
  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    enabled: s.enabled === true,
    provider: s.provider ?? '',
    model: s.model ?? '',
    endpoint: s.endpoint ?? '',
    apiKeySet: key !== '',
    apiKeyMasked: maskSecret(key),
    connectionTested: s.tested === true,
    lastError: s.lastError ?? '',
    lastErrorAt: s.lastErrorAt ?? null,
  };
}

export async function aiFeatureViews() {
  return Promise.all(AI_FEATURES.map((f) => aiFeatureView(f.id)));
}

export const aiProvidersView = () =>
  AI_PROVIDERS.map((p) => ({
    value: p.value,
    label: p.label,
    listsModels: p.listsModels,
    modelHint: p.modelHint ?? null,
    extra: p.extra ?? null,
  }));

export interface SaveAiInput {
  enabled: boolean;
  provider: string;
  model: string;
  /** Blank keeps the saved key. */
  apiKey?: string;
  endpoint?: string;
}

const NOT_TESTED = 'Run "Test Connection" and verify credentials successfully before enabling this feature.';

export async function saveAiFeature(id: string, input: SaveAiInput) {
  featureMeta(id);
  const stored = await readFeature(id);
  const provider = input.provider.trim();
  const model = input.model.trim();
  const endpoint = (input.endpoint ?? '').trim();
  const p = provider ? providerOf(provider) : undefined;
  if (provider && !p) throw Errors.validation(`Unknown AI provider: ${provider}`, [{ field: 'provider', message: 'unknown provider' }]);
  if (p && (input.enabled || endpoint)) {
    const problem = endpointProblem(p, endpoint);
    if (problem) throw Errors.validation(problem, [{ field: 'endpoint', message: problem }]);
  }
  const newKey = (input.apiKey ?? '').trim();
  // A saved key belongs to the provider it was saved with. Switching provider without typing a
  // new key drops it, so it is never sent to the new provider.
  const keepKey = provider === (stored.provider ?? '');
  const next: AiCredentials = { provider, model, apiKey: newKey || (keepKey ? unsealKey(stored.apiKey) : ''), endpoint };
  const [fpNext, fpStored] = await Promise.all([fingerprint(id, next), fingerprint(id, storedCredentials(stored))]);
  const tested = fpNext === fpStored ? stored.tested === true : !!stored.testedFp && fpNext === stored.testedFp;
  if (input.enabled && !(tested && provider && model && next.apiKey)) {
    throw Errors.validation(NOT_TESTED, [{ field: 'enabled', message: 'test the connection first' }]);
  }
  await writeFeature(id, {
    ...stored,
    enabled: input.enabled,
    provider,
    model,
    endpoint,
    apiKey: newKey ? seal(newKey) : keepKey ? (stored.apiKey ?? '') : '',
    tested,
  });
  return { ok: true, feature: await aiFeatureView(id) };
}

export interface VerifyAiInput {
  provider?: string;
  model?: string;
  apiKey?: string;
  endpoint?: string;
}

/**
 * "Test connection": one short prompt with the given credentials. Blank fields come from the
 * saved ones, as in Quickly, so a saved key need not be typed again. Fix: only when the provider
 * is the saved one. Quickly sent the saved key to whichever provider was picked.
 */
export async function verifyAiFeature(id: string, input: VerifyAiInput): Promise<{ ok: boolean; error?: string; connectionTested: boolean }> {
  featureMeta(id);
  const stored = await readFeature(id);
  const provider = input.provider?.trim() || stored.provider || '';
  const same = provider === (stored.provider ?? '');
  const c: AiCredentials = {
    provider,
    model: input.model?.trim() || (same ? (stored.model ?? '') : ''),
    apiKey: input.apiKey?.trim() || (same ? unsealKey(stored.apiKey) : ''),
    endpoint: input.endpoint?.trim() || (same ? (stored.endpoint ?? '') : ''),
  };
  const missing = [!c.provider && 'provider', !c.model && 'model', !c.apiKey && 'API key'].filter(Boolean);
  const testedNow = stored.tested === true;
  if (missing.length) return { ok: false, error: `Please provide: ${missing.join(', ')}`, connectionTested: testedNow };
  const p = providerOf(c.provider);
  if (!p) return { ok: false, error: `Unknown AI provider: ${c.provider}`, connectionTested: testedNow };
  const problem = endpointProblem(p, c.endpoint);
  if (problem) return { ok: false, error: problem, connectionTested: testedNow };

  let text: string;
  try {
    text = await chatCompletion(c, { user: "Say 'Hello'" }, 30_000);
  } catch (err) {
    return { ok: false, error: providerErrorText(err, c.apiKey), connectionTested: testedNow };
  }
  if (!text.trim()) return { ok: false, error: 'Empty response from model', connectionTested: testedNow };

  const [fpTested, fpStored] = await Promise.all([fingerprint(id, c), fingerprint(id, storedCredentials(stored))]);
  const tested = fpTested === fpStored ? true : testedNow;
  await writeFeature(id, { ...stored, testedFp: fpTested, tested, lastError: '', lastErrorAt: null });
  return { ok: true, connectionTested: tested };
}

/**
 * The provider's models for the picker. The key is the one typed in, or else a saved key for the
 * SAME provider (Quickly fell back to any saved key, which another provider would reject).
 */
export async function providerModels(provider: string, input: { apiKey?: string; endpoint?: string; featureId?: string }): Promise<{ models: AiModel[]; error?: string }> {
  const p = providerOf(provider);
  if (!p) return { models: [], error: `Unknown AI provider: ${provider}` };
  let apiKey = input.apiKey?.trim() ?? '';
  let endpoint = input.endpoint?.trim() ?? '';
  if (!apiKey) {
    const ids = [...new Set([input.featureId, ...AI_FEATURES.map((f) => f.id)].filter((x): x is string => !!x && AI_FEATURES.some((f) => f.id === x)))];
    for (const id of ids) {
      const s = await readFeature(id);
      const key = s.provider === provider ? unsealKey(s.apiKey) : '';
      if (key) {
        apiKey = key;
        endpoint ||= s.endpoint ?? '';
        break;
      }
    }
  }
  if (!apiKey) return { models: [], error: 'Provide an API key to fetch models' };
  if (!p.listsModels) return { models: [], error: `${p.label} does not list its models over the API; type the model name` };
  try {
    return { models: await listModels({ provider, apiKey, endpoint }) };
  } catch (err) {
    return { models: [], error: `Could not fetch models: ${providerErrorText(err, apiKey)}` };
  }
}

/** Health → AI features. */
export async function aiHealth() {
  return Promise.all(
    AI_FEATURES.map(async (f) => {
      const s = await readFeature(f.id);
      return {
        id: f.id,
        label: f.label,
        enabled: s.enabled === true,
        apiKeySet: !!s.apiKey,
        connectionTested: s.tested === true,
        lastError: s.lastError ?? '',
        lastErrorAt: s.lastErrorAt ?? null,
      };
    }),
  );
}

/** The credentials to classify with, or null unless the feature is on and complete. */
export async function activeFeatureCredentials(id: AiFeatureId): Promise<AiCredentials | null> {
  const s = await readFeature(id);
  const c = storedCredentials(s);
  return s.enabled === true && c.provider && c.model && c.apiKey ? c : null;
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
 * One reply. A provider failure is recorded (last error, `feature.error`) and the job ends: the
 * reply itself was already handled, so there is nothing to retry. Quickly did the same.
 */
export async function handleClassifyJob(p: ClassifyPayload): Promise<void> {
  const c = await activeFeatureCredentials('reply_classifier');
  if (!c) return;
  const context = await classifierContext(p);
  let raw: string;
  try {
    raw = await completeWithTemperatureRetry(c, { system: REPLY_CLASSIFIER_SYSTEM_PROMPT, user: buildClassifierInput({ ...context, replyText: p.replyText }), temperature: 0 });
  } catch (err) {
    const text = providerErrorText(err, c.apiKey);
    logger.warn({ provider: c.provider, model: c.model, err: text }, 'MailCRM AI reply classification failed');
    await recordFeatureError('reply_classifier', text);
    await emitMailcrmEvent('feature.error', { feature: ERROR_FEATURE, label: featureMeta('reply_classifier').label, error: text });
    return;
  }
  const label = parseClassifierLabel(raw);
  if (!label) {
    logger.warn({ provider: c.provider, model: c.model, output: raw.slice(0, 80) }, 'MailCRM AI reply classifier returned an unexpected answer');
    return;
  }
  await applyClassification(p, label);
  const s = await readFeature('reply_classifier');
  if (s.lastError) await writeFeature('reply_classifier', { ...s, lastError: '', lastErrorAt: null });
  publishUnibox({ type: 'unibox.thread.updated', threadId: p.threadId, mailboxId: p.mailboxId });
  logger.info({ leadId: p.leadId, label }, 'MailCRM AI classified a reply');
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
