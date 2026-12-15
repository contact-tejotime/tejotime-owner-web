import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { saveAiBody, verifyAiBody } from '../../src/modules/mailcrm/ai/ai.schemas';
import {
  activeFeatureCredentials,
  aiFeatureView,
  buildClassifierInput,
  completeWithTemperatureRetry,
  parseClassifierLabel,
  REPLY_CLASSIFIER_SYSTEM_PROMPT,
  saveAiFeature,
  verifyAiFeature,
} from '../../src/modules/mailcrm/ai/classifier';
import {
  AI_PROVIDERS,
  azureOrigin,
  chatCompletion,
  endpointProblem,
  listModels,
  providerErrorText,
  providerOf,
  setAiFetchForTests,
} from '../../src/modules/mailcrm/ai/providers';
import { MAILCRM_EVENTS } from '../../src/modules/mailcrm/events';
import { clientIp } from '../../src/modules/mailcrm/known-ips';
import { checkTargetAtSave, normalizeIp } from '../../src/modules/mailcrm/outbound';
import { clearSettingsCache } from '../../src/modules/mailcrm/settings.service';
import {
  normaliseMailtester,
  saveVerification,
  setVerificationNetworkForTests,
  testVerification,
  verificationActive,
  verificationView,
  verifyCampaignLeads,
  verifyWithMailtester,
} from '../../src/modules/mailcrm/verification';
import { saveVerificationBody, testVerificationBody } from '../../src/modules/mailcrm/verification.schemas';
import { postWebhook, SAMPLE_PAYLOADS, sanitizeForWebhook, webhookUrlProblem } from '../../src/modules/mailcrm/webhooks';

/**
 * Phase 6 (docs/mailcrm.md §AI, §Verification, §Webhooks, §Known IPs), against Quickly's rules and
 * the fixes. No external network: the AI providers and Mailtester get a stubbed fetch, webhooks a
 * throwaway loopback server. Settings live in an in-memory stand-in for mailcrm_setting.
 */

const { settings } = vi.hoisted(() => ({ settings: new Map<string, unknown>() }));

vi.mock('../../src/db/pool', () => ({
  one: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from mailcrm_setting')) {
      const key = params[0] as string;
      return settings.has(key) ? { value: settings.get(key) } : null;
    }
    // Verify all's campaign lookup: every campaign exists here.
    if (sql === 'select 1 from mailcrm_campaign where id = $1') return { '?column?': 1 };
    return null;
  }),
  exec: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('insert into mailcrm_setting')) {
      const key = params[0] as string;
      if (sql.includes('do nothing') && settings.has(key)) return 0;
      settings.set(key, JSON.parse(params[1] as string));
      return 1;
    }
    return 0;
  }),
  many: vi.fn(async () => []),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn(), totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

const FEATURE = 'reply_classifier';
const KEY = 'sk-test-1234';

// ---- A stubbed provider: every request is recorded; `answer` decides the reply ----

const calls: { url: string; init: RequestInit }[] = [];
let answer: (url: string, init: RequestInit) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

function stubProviders(): void {
  setAiFetchForTests(async (url, init) => {
    calls.push({ url, init });
    const a = answer(url, init);
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status });
  });
}

const sent = (i = 0) => ({
  url: calls[i]!.url,
  headers: calls[i]!.init.headers as Record<string, string>,
  body: calls[i]!.init.body ? JSON.parse(String(calls[i]!.init.body)) : undefined,
});

const chat = (content: string) => () => ({ status: 200, body: { choices: [{ message: { content } }] } });

beforeEach(() => {
  settings.clear();
  clearSettingsCache();
  calls.length = 0;
  answer = chat('Hello');
  stubProviders();
});

afterAll(() => setAiFetchForTests(null));

// ---- AI: the classifier itself ----

describe('reply classifier: labels', () => {
  it("reads the label in Quickly's order, so not_interested is not taken for interested", () => {
    expect(parseClassifierLabel('not_interested')).toBe('not_interested');
    expect(parseClassifierLabel(' Interested ')).toBe('interested');
    expect(parseClassifierLabel('unsubscribed')).toBe('unsubscribed');
    expect(parseClassifierLabel('out_of_office')).toBe('out_of_office');
    expect(parseClassifierLabel('wrong_person')).toBe('wrong_person');
    expect(parseClassifierLabel('auto_reply')).toBe('auto_reply');
    expect(parseClassifierLabel('no idea')).toBeNull();
  });

  it('accepts spaces or hyphens for the underscores, "uninterested", and skips a <think> block', () => {
    expect(parseClassifierLabel('Not interested.')).toBe('not_interested');
    expect(parseClassifierLabel('out of office')).toBe('out_of_office');
    expect(parseClassifierLabel('Auto-reply')).toBe('auto_reply');
    expect(parseClassifierLabel('Uninterested')).toBe('not_interested');
    expect(parseClassifierLabel('<think>maybe not_interested? no.</think>\ninterested')).toBe('interested');
  });

  it("keeps Quickly's system prompt word for word", () => {
    expect(REPLY_CLASSIFIER_SYSTEM_PROMPT.startsWith('You are an email reply classifier for a cold-email outreach tool.\n\n')).toBe(true);
    expect(REPLY_CLASSIFIER_SYSTEM_PROMPT).toContain(
      'Respond with ONLY one of these exact values:\n  interested  |  not_interested  |  unsubscribed  |  out_of_office  |  wrong_person  |  auto_reply\n',
    );
    expect(REPLY_CLASSIFIER_SYSTEM_PROMPT.endsWith('Do NOT include any other text, explanation, or punctuation.\n')).toBe(true);
  });

  it('lays out the thread, then the reply, exactly as Quickly (bodies cut at 1500, the reply at 4000)', () => {
    const text = buildClassifierInput({
      threadMessages: [
        { from: 'Sam <sam@ours.io>', timestamp: '2026-01-15 10:00 UTC', body: 'x'.repeat(1600) },
        { from: 'asha@x.io', timestamp: '', body: 'Sounds good' },
      ],
      replyText: 'y'.repeat(4100),
    });
    expect(text.split('\n')).toEqual([
      '=== CONVERSATION THREAD ===',
      '--- [2026-01-15 10:00 UTC] Sam <sam@ours.io> ---',
      'x'.repeat(1500),
      '',
      '--- asha@x.io ---',
      'Sounds good',
      '',
      "=== LEAD'S LATEST REPLY ===",
      'y'.repeat(4000),
    ]);
  });

  it('falls back to the original email (subject, body cut at 2000), or the reply alone', () => {
    expect(buildClassifierInput({ emailSubject: 'Hi', emailBody: 'z'.repeat(2100), replyText: 'Yes' })).toBe(
      `=== ORIGINAL EMAIL SENT ===\nSubject: Hi\n${'z'.repeat(2000)}\n\n=== LEAD'S LATEST REPLY ===\nYes`,
    );
    expect(buildClassifierInput({ replyText: 'Yes' })).toBe("=== LEAD'S LATEST REPLY ===\nYes");
  });
});

// ---- AI: providers ----

describe('AI providers', () => {
  it("lists Quickly's 19 providers, the popular eleven first", () => {
    expect(AI_PROVIDERS.map((p) => p.value)).toEqual([
      'openai', 'anthropic', 'gemini', 'mistral', 'groq', 'cohere', 'together', 'deepseek', 'openrouter', 'perplexity', 'xai',
      'azure', 'bedrock', 'cerebras', 'fireworks', 'huggingface', 'ollama', 'sambanova', 'vertexai',
    ]);
    expect(new Set(AI_PROVIDERS.map((p) => p.label)).size).toBe(19);
  });

  it('OpenAI-compatible: bearer key, system and user, temperature, no redirects', async () => {
    answer = chat(' interested ');
    const text = await chatCompletion({ provider: 'groq', model: 'llama-3.1-8b-instant', apiKey: KEY, endpoint: '' }, { system: 'S', user: 'U', temperature: 0 });
    expect(text).toBe(' interested ');
    const s = sent();
    expect(s.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.body).toEqual({ model: 'llama-3.1-8b-instant', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], temperature: 0 });
    expect(calls[0]!.init.redirect).toBe('error');
  });

  it('leaves temperature out when not asked for (the connection test)', async () => {
    await chatCompletion({ provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY, endpoint: '' }, { user: "Say 'Hello'" });
    expect(sent().body).toEqual({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: "Say 'Hello'" }] });
  });

  it('Anthropic: x-api-key, version header, max_tokens, the system prompt on its own', async () => {
    answer = () => ({ status: 200, body: { content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: 'auto_reply' }] } });
    const text = await chatCompletion({ provider: 'anthropic', model: 'claude-x', apiKey: KEY, endpoint: '' }, { system: 'S', user: 'U', temperature: 0 });
    expect(text).toBe('auto_reply');
    const s = sent();
    expect(s.url).toBe('https://api.anthropic.com/v1/messages');
    expect(s.headers['x-api-key']).toBe(KEY);
    expect(s.headers['anthropic-version']).toBe('2023-06-01');
    expect(s.body).toEqual({ model: 'claude-x', max_tokens: 1024, system: 'S', messages: [{ role: 'user', content: 'U' }], temperature: 0 });
  });

  it('Gemini and Vertex AI: key header, systemInstruction, generationConfig', async () => {
    answer = () => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: 'wrong' }, { text: '_person' }] } }] } });
    const c = { provider: 'gemini', model: 'models/gemini-2.5-flash', apiKey: KEY, endpoint: '' };
    expect(await chatCompletion(c, { system: 'S', user: 'U', temperature: 0 })).toBe('wrong_person');
    let s = sent();
    expect(s.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(s.headers['x-goog-api-key']).toBe(KEY);
    expect(s.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'U' }] }],
      systemInstruction: { parts: [{ text: 'S' }] },
      generationConfig: { temperature: 0 },
    });
    await chatCompletion({ ...c, provider: 'vertexai', model: 'gemini-2.5-flash' }, { user: 'U' });
    s = sent(1);
    expect(s.url).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
    expect(s.url).not.toContain(KEY);
  });

  it('Cohere v2 chat and Bedrock Converse (region host, encoded model id)', async () => {
    answer = () => ({ status: 200, body: { message: { content: [{ type: 'text', text: 'interested' }] } } });
    expect(await chatCompletion({ provider: 'cohere', model: 'command-r', apiKey: KEY, endpoint: '' }, { system: 'S', user: 'U', temperature: 0 })).toBe('interested');
    expect(sent().url).toBe('https://api.cohere.com/v2/chat');
    expect(sent().body).toEqual({ model: 'command-r', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], temperature: 0 });

    answer = () => ({ status: 200, body: { output: { message: { content: [{ text: 'not_interested' }] } } } });
    const model = 'anthropic.claude-3-haiku-20240307-v1:0';
    expect(await chatCompletion({ provider: 'bedrock', model, apiKey: KEY, endpoint: 'eu-west-2' }, { system: 'S', user: 'U', temperature: 0 })).toBe('not_interested');
    const s = sent(1);
    expect(s.url).toBe(`https://bedrock-runtime.eu-west-2.amazonaws.com/model/${encodeURIComponent(model)}/converse`);
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.body).toEqual({ messages: [{ role: 'user', content: [{ text: 'U' }] }], system: [{ text: 'S' }], inferenceConfig: { temperature: 0 } });
  });

  it('Azure: the deployment on an Azure OpenAI host only, with the api-key header', async () => {
    answer = chat('interested');
    await chatCompletion({ provider: 'azure', model: 'my-gpt', apiKey: KEY, endpoint: 'https://acme.openai.azure.com/some/path' }, { user: 'U' });
    expect(sent().url).toBe('https://acme.openai.azure.com/openai/deployments/my-gpt/chat/completions?api-version=2024-10-21');
    expect(sent().headers['api-key']).toBe(KEY);
    expect(azureOrigin('https://evil.example.com')).toBeNull();
    expect(azureOrigin('http://acme.openai.azure.com')).toBeNull();
    expect(endpointProblem(providerOf('azure')!, '')).toBe('Enter the Azure OpenAI endpoint');
    expect(endpointProblem(providerOf('bedrock')!, 'not a region')).toBe('The region looks like us-east-1');
    expect(endpointProblem(providerOf('bedrock')!, '')).toBeNull();
  });

  it('names an error status like the SDKs do and never shows the key', async () => {
    answer = () => ({ status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}` } } });
    const err = await chatCompletion({ provider: 'openai', model: 'm', apiKey: KEY, endpoint: '' }, { user: 'U' }).catch((e) => e);
    expect(err.name).toBe('AuthenticationError');
    expect(providerErrorText(err, KEY)).toBe('AuthenticationError: Error code: 401 - Incorrect API key provided: ***');
    expect(providerErrorText(new Error('x'.repeat(600)), KEY)).toHaveLength(500);
  });

  it('lists models sorted and de-duplicated, from every list shape', async () => {
    answer = () => ({ status: 200, body: { data: [{ id: 'b' }, { id: 'a', name: 'Model A' }, { id: 'a' }] } });
    expect(await listModels({ provider: 'openai', apiKey: KEY, endpoint: '' })).toEqual([
      { id: 'a', name: 'Model A' },
      { id: 'b', name: 'b' },
    ]);
    answer = () => ({ status: 200, body: [{ id: 'x', display_name: 'X' }] });
    expect(await listModels({ provider: 'together', apiKey: KEY, endpoint: '' })).toEqual([{ id: 'x', name: 'X' }]);
    answer = () => ({
      status: 200,
      body: {
        models: [
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
        ],
      },
    });
    expect(await listModels({ provider: 'gemini', apiKey: KEY, endpoint: '' })).toEqual([{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }]);
    await expect(listModels({ provider: 'perplexity', apiKey: KEY, endpoint: '' })).rejects.toThrow('type the model name');
  });

  it('drops temperature for a model that refuses it, and remembers the model', async () => {
    answer = (_u, init) =>
      'temperature' in JSON.parse(String(init.body))
        ? { status: 400, body: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } }
        : { status: 200, body: { choices: [{ message: { content: 'auto_reply' } }] } };
    const c = { provider: 'openai', model: 'o3-mini', apiKey: KEY, endpoint: '' };
    expect(await completeWithTemperatureRetry(c, { user: 'U', temperature: 0 })).toBe('auto_reply');
    expect(calls).toHaveLength(2);
    expect(settings.get('ai_no_temperature')).toEqual(['openai:o3-mini']);
    clearSettingsCache();
    expect(await completeWithTemperatureRetry(c, { user: 'U', temperature: 0 })).toBe('auto_reply');
    expect(calls).toHaveLength(3);
  });
});

// ---- AI: Settings ----

describe('AI settings: provider, model and key from env (owner, 2026-12-11)', () => {
  const saved = { key: env.AUTOFILL_API_KEY, model: env.AUTOFILL_MODEL };
  beforeEach(() => {
    env.AUTOFILL_API_KEY = KEY;
    env.AUTOFILL_MODEL = 'openai/gpt-oss-120b';
  });
  afterAll(() => {
    env.AUTOFILL_API_KEY = saved.key;
    env.AUTOFILL_MODEL = saved.model;
  });
  const stored = () => settings.get(`ai:${FEATURE}`) as Record<string, unknown> | undefined;

  it('shows Groq and AUTOFILL_MODEL from env, and only whether the key is set, never the key', async () => {
    const v = await aiFeatureView(FEATURE);
    expect(v).toMatchObject({
      provider: 'groq',
      providerLabel: 'Groq',
      model: 'openai/gpt-oss-120b',
      apiKeySet: true,
      keyVar: 'AUTOFILL_API_KEY',
      modelVar: 'AUTOFILL_MODEL',
      enabled: false,
      connectionTested: false,
    });
    expect(JSON.stringify(v)).not.toContain(KEY);
    expect(JSON.stringify(v)).not.toContain(KEY.slice(-2) + '"');
  });

  it('switching on runs the test with the env settings once, and then classifies with them', async () => {
    const r = await saveAiFeature(FEATURE, { enabled: true });
    expect(r.feature).toMatchObject({ enabled: true, connectionTested: true });
    expect(calls).toHaveLength(1);
    expect(sent().url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(sent().headers.authorization).toBe(`Bearer ${KEY}`);
    expect(sent().body).toEqual({ model: 'openai/gpt-oss-120b', messages: [{ role: 'user', content: "Say 'Hello'" }] });
    expect(await activeFeatureCredentials('reply_classifier')).toEqual({ provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: KEY, endpoint: '' });
    // Off and on again: the settings already passed, so the provider isn't asked twice.
    await saveAiFeature(FEATURE, { enabled: false });
    expect(await activeFeatureCredentials('reply_classifier')).toBeNull();
    await saveAiFeature(FEATURE, { enabled: true });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(stored())).not.toContain(KEY);
  });

  it('refuses to switch on without AUTOFILL_API_KEY, without calling anyone; off still works', async () => {
    env.AUTOFILL_API_KEY = '';
    await expect(saveAiFeature(FEATURE, { enabled: true })).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining('AUTOFILL_API_KEY') });
    expect(await verifyAiFeature(FEATURE)).toMatchObject({ ok: false, error: expect.stringContaining('AUTOFILL_API_KEY'), connectionTested: false });
    expect(calls).toHaveLength(0);
    expect((await aiFeatureView(FEATURE)).apiKeySet).toBe(false);
    await expect(saveAiFeature(FEATURE, { enabled: false })).resolves.toMatchObject({ feature: { enabled: false } });
  });

  it('refuses to switch on when the test fails, with the provider error and the key hidden', async () => {
    answer = () => ({ status: 401, body: { error: { message: `Invalid API Key: ${KEY}` } } });
    const err = await saveAiFeature(FEATURE, { enabled: true }).catch((e) => e);
    expect(err).toMatchObject({ httpStatus: 400, message: 'The connection test failed: AuthenticationError: Error code: 401 - Invalid API Key: ***' });
    expect((await aiFeatureView(FEATURE)).enabled).toBe(false);
    answer = () => ({ status: 200, body: { choices: [{ message: { content: '  ' } }] } });
    // Since the Gemini fallback (2026-12-15) the test also reports each provider it asked; Groq alone here.
    expect(await verifyAiFeature(FEATURE)).toEqual({
      ok: false,
      error: 'Empty response from model',
      connectionTested: false,
      providers: [{ provider: 'groq', model: 'openai/gpt-oss-120b', ok: false, error: 'Empty response from model' }],
    });
  });

  it('a changed AUTOFILL_MODEL reads as not tested until the next test', async () => {
    expect(await verifyAiFeature(FEATURE)).toEqual({
      ok: true,
      connectionTested: true,
      providers: [{ provider: 'groq', model: 'openai/gpt-oss-120b', ok: true }],
    });
    env.AUTOFILL_MODEL = 'llama-3.3-70b-versatile';
    expect((await aiFeatureView(FEATURE)).connectionTested).toBe(false);
    await saveAiFeature(FEATURE, { enabled: true });
    expect(calls).toHaveLength(2);
    expect(sent(1).body.model).toBe('llama-3.3-70b-versatile');
    expect((await aiFeatureView(FEATURE)).connectionTested).toBe(true);
  });

  it('ignores a provider and key saved before the change, and drops them at the next save', async () => {
    settings.set(`ai:${FEATURE}`, { enabled: true, provider: 'openai', model: 'gpt-4o', apiKey: 'enc1:old-sealed-key', endpoint: '', tested: true });
    expect(await activeFeatureCredentials('reply_classifier')).toMatchObject({ provider: 'groq', apiKey: KEY });
    expect(await aiFeatureView(FEATURE)).toMatchObject({ provider: 'groq', connectionTested: false });
    await saveAiFeature(FEATURE, { enabled: false });
    expect(stored()).toEqual({ enabled: false, testedFp: '', lastError: '', lastErrorAt: null });
  });

  it('takes only the on switch: a provider, model, key or endpoint is a 400', () => {
    expect(saveAiBody.safeParse({ enabled: true }).success).toBe(true);
    for (const extra of [{ provider: 'openai' }, { model: 'm' }, { apiKey: 'k' }, { endpoint: 'e' }]) {
      expect(saveAiBody.safeParse({ enabled: true, ...extra }).success).toBe(false);
      expect(verifyAiBody.safeParse(extra).success).toBe(false);
    }
    expect(verifyAiBody.safeParse({}).success).toBe(true);
  });

  it('refuses an unknown feature', async () => {
    await expect(saveAiFeature('nope', { enabled: false })).rejects.toMatchObject({ httpStatus: 404 });
    await expect(verifyAiFeature('providers')).rejects.toMatchObject({ httpStatus: 404 });
  });
});

// ---- Email verification ----

describe('Mailtester Ninja', () => {
  it("maps Quickly's answers", () => {
    expect(normaliseMailtester('a@x.io', { code: 'ok', message: 'Accepted' }).status).toBe('valid');
    expect(normaliseMailtester('a@x.io', { code: 'mb', message: 'Limited' }).status).toBe('valid');
    expect(normaliseMailtester('a@x.io', { code: 'mb', message: 'Catch-All' })).toMatchObject({ status: 'catch_all', message: 'Catch-all domain' });
    expect(normaliseMailtester('a@x.io', { code: 'ko', message: 'Low Quality' }).status).toBe('risky');
    expect(normaliseMailtester('a@x.io', { code: 'ko', message: 'Rejected' })).toMatchObject({ status: 'invalid', failed: false });
  });

  it('an answer with no verdict, or about the account, is unknown (Quickly marked the lead invalid)', () => {
    expect(normaliseMailtester('a@x.io', { error: 'bad' })).toMatchObject({ status: 'unknown', failed: true });
    expect(normaliseMailtester('a@x.io', { code: 'ko', message: 'Invalid Key' })).toMatchObject({ status: 'unknown', failed: true });
    expect(normaliseMailtester('a@x.io', { code: 'ko', message: 'Not enough credits' })).toMatchObject({ status: 'unknown', failed: true });
    expect(normaliseMailtester('a@x.io', 'nope')).toMatchObject({ status: 'unknown', failed: true });
  });

  it('encodes the address, waits 3·n s after a 429, and gives up after three tries', async () => {
    const urls: string[] = [];
    const sleeps: number[] = [];
    let replies: (() => Response)[] = [() => new Response('', { status: 429 }), () => new Response(JSON.stringify({ code: 'ok', message: 'Accepted' }))];
    setVerificationNetworkForTests({
      fetch: async (url) => {
        urls.push(url);
        return replies.shift()!();
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    try {
      expect(await verifyWithMailtester('a+b@x.io', 'k&y')).toMatchObject({ status: 'valid' });
      expect(urls[0]).toBe('https://happy.mailtester.ninja/ninja?key=k%26y&email=a%2Bb%40x.io');
      expect(sleeps).toEqual([3000]);

      replies = [() => new Response('{}', { status: 500 })];
      expect(await verifyWithMailtester('a@x.io', 'k')).toMatchObject({ status: 'unknown', message: 'HTTP 500', failed: true });

      sleeps.length = 0;
      replies = [1, 2, 3].map(() => () => {
        throw new TypeError('fetch failed');
      });
      expect(await verifyWithMailtester('a@x.io', 'k')).toMatchObject({ status: 'unknown', message: 'All retries exhausted', failed: true });
      expect(sleeps).toEqual([2000, 2000, 2000]);

      // MAILCRM_MAILTESTER_URL, for the smoke test's stand-in.
      const url = env.MAILCRM_MAILTESTER_URL;
      (env as { MAILCRM_MAILTESTER_URL: string }).MAILCRM_MAILTESTER_URL = 'http://127.0.0.1:9/ninja';
      try {
        replies = [() => new Response(JSON.stringify({ code: 'ok', message: 'Accepted' }))];
        await verifyWithMailtester('a@x.io', 'k');
        expect(urls.at(-1)).toBe('http://127.0.0.1:9/ninja?key=k&email=a%40x.io');
      } finally {
        (env as { MAILCRM_MAILTESTER_URL: string }).MAILCRM_MAILTESTER_URL = url;
      }
    } finally {
      setVerificationNetworkForTests({ fetch: null, sleep: null });
    }
  });
});

describe('verification settings: the key comes from the env (owner, 2026-12-11)', () => {
  const live = { key: env.MAILCRM_MAILTESTER_API_KEY, url: env.MAILCRM_MAILTESTER_URL };
  const setKey = (k: string) => {
    (env as { MAILCRM_MAILTESTER_API_KEY: string }).MAILCRM_MAILTESTER_API_KEY = k;
  };
  let urls: string[] = [];
  let reply: unknown;

  beforeEach(() => {
    urls = [];
    reply = { code: 'ok', message: 'Accepted' };
    setKey('');
    (env as { MAILCRM_MAILTESTER_URL: string }).MAILCRM_MAILTESTER_URL = 'https://happy.mailtester.ninja/ninja';
    setVerificationNetworkForTests({
      fetch: async (url) => {
        urls.push(url);
        return new Response(JSON.stringify(reply));
      },
      sleep: async () => undefined,
    });
  });

  afterEach(() => {
    setKey(live.key);
    (env as { MAILCRM_MAILTESTER_URL: string }).MAILCRM_MAILTESTER_URL = live.url;
    setVerificationNetworkForTests({ fetch: null, sleep: null });
  });

  it('without MAILCRM_MAILTESTER_API_KEY it names the variable to set, stays off and calls nobody', async () => {
    expect(await verificationView()).toEqual({
      enabled: false,
      provider: 'mailtester',
      providerLabel: 'Mailtester Ninja',
      apiKeySet: false,
      keyVar: 'MAILCRM_MAILTESTER_API_KEY',
      connectionTested: false,
      lastError: '',
      lastErrorAt: null,
    });
    await expect(saveVerification({ enabled: true })).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining('MAILCRM_MAILTESTER_API_KEY') });
    await expect(testVerification()).rejects.toMatchObject({ httpStatus: 400, message: expect.stringContaining('MAILCRM_MAILTESTER_API_KEY') });
    expect(urls).toEqual([]);
    expect(await verificationActive()).toBe(false);
  });

  it('switching on runs the test first: no verdict keeps it off; the key is never shown or stored', async () => {
    setKey('mk-12345');
    reply = { error: 'nope' };
    await expect(saveVerification({ enabled: true })).rejects.toMatchObject({ httpStatus: 400, message: 'The connection test failed: Unrecognised answer' });
    expect(await verificationView()).toMatchObject({ enabled: false, apiKeySet: true, connectionTested: false });
    reply = { code: 'ok', message: 'Accepted' };
    const on = await saveVerification({ enabled: true });
    expect(on).toMatchObject({ ok: true, enabled: true, apiKeySet: true, connectionTested: true });
    expect(urls.at(-1)).toBe('https://happy.mailtester.ninja/ninja?key=mk-12345&email=test%40gmail.com');
    expect(JSON.stringify(on)).not.toContain('mk-12345');
    expect(JSON.stringify([...settings.values()])).not.toContain('mk-12345');
    expect(await verificationActive()).toBe(true);
    // Already tested: off and on again asks Mailtester nothing more.
    const asked = urls.length;
    await saveVerification({ enabled: false });
    expect(await verificationActive()).toBe(false);
    await saveVerification({ enabled: true });
    expect(urls.length).toBe(asked);
    // The key taken out of the env: still switched on, but nothing is checked (leads go unverified).
    setKey('');
    expect(await verificationView()).toMatchObject({ enabled: true, apiKeySet: false, connectionTested: false });
    expect(await verificationActive()).toBe(false);
  });

  it('a changed key reads as not tested until "Test connection" passes; a failed test changes nothing', async () => {
    setKey('mk-12345');
    await saveVerification({ enabled: true });
    setKey('mk-67890');
    expect(await verificationView()).toMatchObject({ enabled: true, connectionTested: false });
    reply = { code: 'ko', message: 'Invalid Key' };
    expect(await testVerification()).toEqual({ ok: false, status: 'unknown', message: 'Invalid Key', connectionTested: false });
    expect(await verificationView()).toMatchObject({ connectionTested: false });
    reply = { code: 'ok', message: 'Accepted' };
    expect(await testVerification()).toEqual({ ok: true, status: 'valid', message: 'Accepted', connectionTested: true });
    expect(await verificationView()).toMatchObject({ enabled: true, connectionTested: true });
    expect(urls.every((u) => u.includes('key=mk-67890') || u.includes('key=mk-12345'))).toBe(true);
  });

  it('a row saved before 2026-12-11: its typed key and custom API are never read, and the next save drops them', async () => {
    settings.set('email_verification', {
      enabled: true,
      provider: 'custom',
      apiKey: 'enc1:old-key',
      customUrl: 'enc1:old-url',
      customFieldPath: 'status',
      tested: true,
      testedFp: 'old',
    });
    clearSettingsCache();
    expect(await verificationView()).toMatchObject({ enabled: true, provider: 'mailtester', apiKeySet: false, connectionTested: false });
    expect(await verificationActive()).toBe(false);
    await saveVerification({ enabled: false });
    expect(settings.get('email_verification')).toEqual({ enabled: false, testedFp: 'old', lastError: '', lastErrorAt: null });
    expect(urls).toEqual([]);
  });

  it('the bodies: the on switch alone, and an empty test (a key, provider or custom API is a 400)', () => {
    expect(saveVerificationBody.safeParse({ enabled: true }).success).toBe(true);
    expect(saveVerificationBody.safeParse({}).success).toBe(false);
    for (const extra of [{ apiKey: 'mk-1' }, { provider: 'mailtester' }, { customUrl: 'https://x.example/?e={email}' }, { customFieldPath: 'status' }]) {
      expect(saveVerificationBody.safeParse({ enabled: true, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(testVerificationBody.safeParse({}).success).toBe(true);
    expect(testVerificationBody.safeParse({ apiKey: 'mk-1' }).success).toBe(false);
  });

  it('Verify all while off is a 409 that names the route to switch it on: it has no screen since 2026-12-11', async () => {
    type Refusal = { httpStatus: number; code: string; message: string };
    const noKey = (await verifyCampaignLeads('c-1', false).catch((e: unknown) => e)) as Refusal;
    expect(noKey).toMatchObject({ httpStatus: 409, code: 'VERIFICATION_OFF' });
    expect(noKey.message).toBe(
      'Email verification is off: MAILCRM_MAILTESTER_API_KEY isn\'t set in the backend env. Set it, restart the backend, and turn verification on: POST /settings/email-verification with {"enabled": true}.',
    );
    setKey('mk-12345');
    const switchedOff = (await verifyCampaignLeads('c-1', true).catch((e: unknown) => e)) as Refusal;
    expect(switchedOff).toMatchObject({ httpStatus: 409, code: 'VERIFICATION_OFF' });
    expect(switchedOff.message).toBe('Email verification is off. Turn it on first: POST /settings/email-verification with {"enabled": true}.');
    // The old wording sent the caller to Settings → Features, which the panel no longer has.
    for (const m of [noKey.message, switchedOff.message]) expect(m).not.toContain('Settings →');
    expect(urls).toEqual([]);
  });
});

// ---- Webhooks ----

describe('webhooks', () => {
  it('strips < and > from every string, nested ones too', () => {
    expect(sanitizeForWebhook({ a: '<b>x</b>', n: 1, l: ['<i>', { d: 'e>' }], z: null })).toEqual({ a: 'bx/b', n: 1, l: ['i', { d: 'e' }], z: null });
  });

  it("checks addresses like Quickly's validate_webhook_url", () => {
    expect(webhookUrlProblem('ftp://x.io/h')).toBe('URL scheme must be http or https');
    expect(webhookUrlProblem('http://hooks.example.com/h')).toBe('Production webhooks must use https');
    expect(webhookUrlProblem('http://localhost:9/h')).toBe('Localhost webhook targets are not allowed');
    expect(webhookUrlProblem('https://hooks.example.com/h')).toBeNull();
  });

  it('has a sample for every event, and lead.replied names its campaign', () => {
    expect(Object.keys(SAMPLE_PAYLOADS).sort()).toEqual([...MAILCRM_EVENTS].sort());
    expect(SAMPLE_PAYLOADS['lead.replied']).toHaveProperty('campaign_id');
  });

  describe('delivery (development mode, to a local receiver)', () => {
    let server: http.Server;
    let base = '';
    const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    let status = 200;
    const mode = env.MAILCRM_MODE;

    beforeAll(async () => {
      (env as { MAILCRM_MODE: string }).MAILCRM_MODE = 'development';
      server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          got.push({ headers: req.headers, body });
          res.statusCode = status;
          if (status === 302) res.setHeader('location', 'https://example.com/');
          res.end('ok');
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
      (env as { MAILCRM_MODE: string }).MAILCRM_MODE = mode;
      server.closeAllConnections?.();
      server.close();
    });

    afterEach(() => {
      got.length = 0;
      status = 200;
    });

    it('posts the envelope with the Bearer secret, an HMAC signature and the delivery id', async () => {
      const r = await postWebhook({ url: `${base}/h`, secret: 's3cret' }, 'lead.replied', { lead_email: '<a@x.io>', n: 1 }, 'd-1');
      expect(r).toMatchObject({ ok: true, status: 200, error: null });
      const { headers, body } = got[0]!;
      const payload = JSON.parse(body);
      expect(payload).toMatchObject({ event: 'lead.replied', data: { lead_email: 'a@x.io', n: 1 }, delivery_id: 'd-1' });
      expect(typeof payload.timestamp).toBe('string');
      expect(headers.authorization).toBe('Bearer s3cret');
      expect(headers['x-mailcrm-delivery']).toBe('d-1');
      expect(headers['x-mailcrm-event']).toBe('lead.replied');
      const ts = String(headers['x-mailcrm-timestamp']);
      expect(headers['x-mailcrm-signature']).toBe(`v1=${createHmac('sha256', 's3cret').update(`${ts}.${body}`).digest('hex')}`);
    });

    it('sends no auth headers without a secret, and counts only a 2xx as delivered', async () => {
      await postWebhook({ url: `${base}/h`, secret: '' }, 'email.sent', {});
      expect(got[0]!.headers.authorization).toBeUndefined();
      expect(got[0]!.headers['x-mailcrm-signature']).toBeUndefined();
      status = 302;
      expect(await postWebhook({ url: `${base}/h`, secret: '' }, 'email.sent', {})).toMatchObject({ ok: false, status: 302, error: 'HTTP 302' });
      status = 500;
      expect(await postWebhook({ url: `${base}/h`, secret: '' }, 'email.sent', {})).toMatchObject({ ok: false, status: 500 });
    });
  });

  it('refuses this machine outside development mode, before sending anything', async () => {
    expect(await postWebhook({ url: 'http://127.0.0.1:9/h', secret: '' }, 'email.sent', {})).toMatchObject({
      ok: false,
      error: 'Blocked: Localhost webhook targets are not allowed',
    });
  });
});

// ---- Known IPs and outbound addresses ----

describe('known IPs', () => {
  it('spells each address one way', () => {
    expect(normalizeIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeIp('[2001:DB8::1]')).toBe('2001:db8::1');
    expect(normalizeIp(' 10.0.0.1 ')).toBe('10.0.0.1');
    expect(normalizeIp('example.com')).toBeNull();
    expect(normalizeIp(undefined)).toBeNull();
  });

  it("takes the browser's address from the panel, else the socket's", () => {
    const req = (header: string | undefined, ip: string) => ({ get: (h: string) => (h.toLowerCase() === 'x-mailcrm-client-ip' ? header : undefined), ip }) as unknown as Request;
    expect(clientIp(req('198.51.100.7', '::ffff:10.0.0.2'))).toBe('198.51.100.7');
    expect(clientIp(req('not an ip', '::ffff:10.0.0.2'))).toBe('10.0.0.2');
    expect(clientIp(req(undefined, ''))).toBeNull();
  });

  it('checks a saved URL leniently: private refused, this machine only when allowed', async () => {
    expect(await checkTargetAtSave('http://localhost:9/h', { allowLoopback: false })).toBe('that address is private or not allowed');
    expect(await checkTargetAtSave('http://localhost:9/h', { allowLoopback: true })).toBeNull();
    expect(await checkTargetAtSave('https://10.1.2.3/h', { allowLoopback: true })).toBe('that address is private or not allowed');
    expect(await checkTargetAtSave('https://does-not-resolve.invalid/h', { allowLoopback: false })).toBeNull();
  });
});
