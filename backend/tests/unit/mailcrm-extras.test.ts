import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import {
  buildClassifierInput,
  completeWithTemperatureRetry,
  parseClassifierLabel,
  providerModels,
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
  customUrlProblem,
  getNested,
  normaliseCustom,
  normaliseMailtester,
  saveVerification,
  setVerificationNetworkForTests,
  testMailtester,
  verifyWithCustom,
  verifyWithMailtester,
} from '../../src/modules/mailcrm/verification';
import { postWebhook, SAMPLE_PAYLOADS, sanitizeForWebhook, webhookUrlProblem } from '../../src/modules/mailcrm/webhooks';

/**
 * Phase 6 (docs/mailcrm.md §AI, §Verification, §Webhooks, §Known IPs), against Quickly's rules and
 * the fixes. No external network: providers get a stubbed fetch, webhooks and the custom API a
 * throwaway loopback server. Settings live in an in-memory stand-in for mailcrm_setting.
 */

const { settings } = vi.hoisted(() => ({ settings: new Map<string, unknown>() }));

vi.mock('../../src/db/pool', () => ({
  one: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from mailcrm_setting')) {
      const key = params[0] as string;
      return settings.has(key) ? { value: settings.get(key) } : null;
    }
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

describe('AI settings: test before enabling', () => {
  const save = (over: Partial<Parameters<typeof saveAiFeature>[1]> = {}) =>
    saveAiFeature(FEATURE, { enabled: false, provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY, ...over });
  const NOT_TESTED = 'Run "Test Connection" and verify credentials successfully before enabling this feature.';

  it('refuses to switch on credentials that never passed a test', async () => {
    await expect(save({ enabled: true })).rejects.toMatchObject({ httpStatus: 400, message: NOT_TESTED });
  });

  it('test first, then save the same credentials: may switch on', async () => {
    expect(await verifyAiFeature(FEATURE, { provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY })).toEqual({ ok: true, connectionTested: false });
    const r = await save({ enabled: true });
    expect(r.feature).toMatchObject({ enabled: true, connectionTested: true, apiKeySet: true, apiKeyMasked: 'sk***34', provider: 'openai' });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('save first, then test with blank fields (the saved key is used): may switch on', async () => {
    await save();
    expect(await verifyAiFeature(FEATURE, {})).toEqual({ ok: true, connectionTested: true });
    expect(sent().headers.authorization).toBe(`Bearer ${KEY}`);
    await expect(save({ enabled: true, apiKey: '' })).resolves.toMatchObject({ ok: true, feature: { enabled: true } });
  });

  it('other credentials need a new test; switching off never does', async () => {
    await save();
    await verifyAiFeature(FEATURE, {});
    await save({ enabled: true });
    await expect(save({ enabled: true, model: 'gpt-4o' })).rejects.toMatchObject({ message: NOT_TESTED });
    const off = await save({ enabled: false, model: 'gpt-4o' });
    expect(off.feature).toMatchObject({ enabled: false, connectionTested: false, model: 'gpt-4o' });
  });

  it('says what is missing, and a failed test is not a pass', async () => {
    expect(await verifyAiFeature(FEATURE, {})).toEqual({ ok: false, error: 'Please provide: provider, model, API key', connectionTested: false });
    answer = () => ({ status: 200, body: { choices: [{ message: { content: '  ' } }] } });
    expect(await verifyAiFeature(FEATURE, { provider: 'openai', model: 'm', apiKey: KEY })).toEqual({
      ok: false,
      error: 'Empty response from model',
      connectionTested: false,
    });
    await expect(saveAiFeature(FEATURE, { enabled: true, provider: 'openai', model: 'm', apiKey: KEY })).rejects.toMatchObject({ message: NOT_TESTED });
  });

  it('refuses an unknown provider or feature', async () => {
    await expect(save({ provider: 'nope' })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(saveAiFeature('nope', { enabled: false, provider: '', model: '' })).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('never sends a saved key to another provider, and drops it when the provider changes', async () => {
    await save();
    expect(await verifyAiFeature(FEATURE, { provider: 'groq', model: 'llama-3.1-8b-instant' })).toEqual({
      ok: false,
      error: 'Please provide: API key',
      connectionTested: false,
    });
    expect(calls).toHaveLength(0);
    const switched = await save({ provider: 'groq', model: 'llama-3.1-8b-instant', apiKey: '' });
    expect(switched.feature).toMatchObject({ provider: 'groq', apiKeySet: false, connectionTested: false });
    expect(await verifyAiFeature(FEATURE, {})).toMatchObject({ ok: false, error: 'Please provide: API key' });
    expect(calls).toHaveLength(0);
  });

  it("loads models with a saved key only when it is the same provider's", async () => {
    await save();
    expect(await providerModels('anthropic', {})).toEqual({ models: [], error: 'Provide an API key to fetch models' });
    answer = () => ({ status: 200, body: { data: [{ id: 'gpt-4o' }] } });
    expect(await providerModels('openai', {})).toEqual({ models: [{ id: 'gpt-4o', name: 'gpt-4o' }] });
    expect(sent().headers.authorization).toBe(`Bearer ${KEY}`);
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
    } finally {
      setVerificationNetworkForTests({ fetch: null, sleep: null });
    }
  });
});

describe('custom verification API', () => {
  const cfg = { url: '', method: 'GET' as const, fieldPath: 'result.status', validValues: ['Deliverable', 'ok'], invalidValues: ['undeliverable'] };

  it('reads a dot path (a number indexes a list), case-insensitively against the lists', () => {
    expect(getNested({ a: { b: [{ c: 1 }] } }, 'a.b.0.c')).toBe(1);
    expect(getNested({ a: 1 }, 'a.b')).toBeUndefined();
    expect(normaliseCustom(cfg, 'a@x.io', { result: { status: 'DELIVERABLE' } })).toMatchObject({
      status: 'valid',
      message: `field 'result.status' = "DELIVERABLE"`,
    });
    expect(normaliseCustom(cfg, 'a@x.io', { result: { status: 'Undeliverable' } }).status).toBe('invalid');
    expect(normaliseCustom(cfg, 'a@x.io', { result: {} })).toMatchObject({ status: 'unknown', message: "field 'result.status' = null" });
    expect(normaliseCustom({ ...cfg, fieldPath: 'ok', validValues: ['true'] }, 'a@x.io', { ok: true }).status).toBe('valid');
  });

  it('wants {email} and https; this machine only in development mode', () => {
    expect(customUrlProblem('https://api.example.com/v')).toBe('The URL must contain {email}');
    expect(customUrlProblem('http://api.example.com/v?e={email}')).toBe('The URL must use https');
    expect(customUrlProblem('https://api.example.com/v?e={email}')).toBeNull();
    expect(customUrlProblem('http://localhost:9/v?e={email}')).toBe('Addresses on this machine are allowed only in development mode');
  });

  describe('against a local API (development mode)', () => {
    let server: http.Server;
    let base = '';
    const seen: { method: string; url: string; length: string | undefined }[] = [];
    let reply: (res: http.ServerResponse) => void = (res) => res.end('{}');
    const mode = env.MAILCRM_MODE;

    beforeAll(async () => {
      (env as { MAILCRM_MODE: string }).MAILCRM_MODE = 'development';
      server = http.createServer((req, res) => {
        seen.push({ method: req.method!, url: req.url!, length: req.headers['content-length'] });
        req.resume();
        reply(res);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
      (env as { MAILCRM_MODE: string }).MAILCRM_MODE = mode;
      server.closeAllConnections?.();
      server.close();
    });

    it('sends the encoded address, GET or an empty POST, and maps the answer', async () => {
      reply = (res) => res.end(JSON.stringify({ result: { status: 'deliverable' } }));
      expect(await verifyWithCustom({ ...cfg, url: `${base}/check?email={email}` }, 'a+b@x.io')).toMatchObject({ status: 'valid', failed: false });
      expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/check?email=a%2Bb%40x.io' });
      await verifyWithCustom({ ...cfg, method: 'POST', url: `${base}/check/{email}` }, 'a@x.io');
      expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/check/a%40x.io', length: '0' });
    });

    it('an error status, a non-JSON answer or a redirect is a failed check, not a verdict', async () => {
      const url = `${base}/check?email={email}`;
      reply = (res) => {
        res.statusCode = 503;
        res.end('{}');
      };
      expect(await verifyWithCustom({ ...cfg, url }, 'a@x.io')).toMatchObject({ status: 'unknown', message: 'HTTP 503', failed: true });
      reply = (res) => res.end('<html>');
      expect(await verifyWithCustom({ ...cfg, url }, 'a@x.io')).toMatchObject({ message: 'Response was not valid JSON', failed: true });
      reply = (res) => {
        res.statusCode = 302;
        res.setHeader('location', 'http://10.0.0.1/');
        res.end();
      };
      expect(await verifyWithCustom({ ...cfg, url }, 'a@x.io')).toMatchObject({ message: 'HTTP 302', failed: true });
    });
  });
});

describe('verification settings', () => {
  it('needs a passed test before switching on, and the test counts only with a verdict', async () => {
    const base = { provider: 'mailtester' as const, customUrl: '', customMethod: 'GET' as const, customFieldPath: '', customValidValues: [], customInvalidValues: [] };
    await expect(saveVerification({ ...base, enabled: true, apiKey: 'mk-12345' })).rejects.toMatchObject({
      message: 'Run "Test Connection" and verify credentials successfully before enabling email verification.',
    });
    await saveVerification({ ...base, enabled: false, apiKey: 'mk-12345' });
    let reply = JSON.stringify({ error: 'nope' });
    setVerificationNetworkForTests({ fetch: async () => new Response(reply), sleep: async () => undefined });
    try {
      expect(await testMailtester()).toMatchObject({ ok: false, status: 'unknown', connectionTested: false });
      reply = JSON.stringify({ code: 'ok', message: 'Accepted' });
      expect(await testMailtester()).toMatchObject({ ok: true, status: 'valid', connectionTested: true });
      const on = await saveVerification({ ...base, enabled: true });
      expect(on).toMatchObject({ ok: true, enabled: true, connectionTested: true, apiKeySet: true, apiKeyMasked: 'mk***45' });
      expect(JSON.stringify(on)).not.toContain('mk-12345');
    } finally {
      setVerificationNetworkForTests({ fetch: null, sleep: null });
    }
  });

  it('refuses a custom URL without {email} or over plain http', async () => {
    const input = { enabled: false, provider: 'custom' as const, customMethod: 'GET' as const, customFieldPath: 'x', customValidValues: [], customInvalidValues: [] };
    await expect(saveVerification({ ...input, customUrl: 'https://api.example.com/v' })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(saveVerification({ ...input, customUrl: 'http://api.example.com/v?e={email}' })).rejects.toMatchObject({ httpStatus: 400 });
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
