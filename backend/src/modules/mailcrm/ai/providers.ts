/**
 * The AI providers MailCRM can ask to classify a lead's reply (Quickly's ai_classifier.py, which
 * went through the any-llm library). These are the 19 providers Quickly names, in its order: the
 * eleven most used first, then the rest alphabetically. Each one is called over HTTPS at its own
 * fixed API host with the owner's key, with no SDK. The provider's address is never something the
 * owner types in. The one exception is Azure, whose endpoint must be an Azure OpenAI host.
 *
 * Differences from Quickly (docs/mailcrm.md §AI):
 *  - "Ollama" is Ollama's cloud API (ollama.com, with a key). A model server running on the API's
 *    own machine is not reachable. The same goes for any-llm's other local servers (LM Studio,
 *    llamafile, llama.cpp, vLLM), which Quickly showed under generic names.
 *  - AWS Bedrock uses a Bedrock API key and a region. Vertex AI uses an API key (express mode).
 *    Azure uses an API key and the resource endpoint, and the "model" is the deployment name.
 *  - The key never travels in a URL (Quickly's model list took it as `?api_key=`), and provider
 *    errors are shown with the key replaced by ***.
 */

export type AiKind = 'openai' | 'azure' | 'anthropic' | 'gemini' | 'vertex' | 'cohere' | 'bedrock';

export interface AiProvider {
  value: string;
  label: string;
  kind: AiKind;
  /** OpenAI-compatible providers: the API root. */
  baseUrl?: string;
  /** A second setting this provider needs, stored as `endpoint`. */
  extra?: { kind: 'endpoint' | 'region'; label: string; placeholder: string };
  /** Whether the provider lists its models over the API; otherwise the model is typed in. */
  listsModels: boolean;
  /** Shown in the model field when the list cannot be loaded. */
  modelHint?: string;
}

export const AI_PROVIDERS: readonly AiProvider[] = [
  { value: 'openai', label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', listsModels: true },
  { value: 'anthropic', label: 'Anthropic', kind: 'anthropic', listsModels: true },
  { value: 'gemini', label: 'Google (Gemini)', kind: 'gemini', listsModels: true },
  { value: 'mistral', label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', listsModels: true },
  { value: 'groq', label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', listsModels: true },
  { value: 'cohere', label: 'Cohere', kind: 'cohere', listsModels: true },
  { value: 'together', label: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', listsModels: true },
  { value: 'deepseek', label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com', listsModels: true },
  { value: 'openrouter', label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', listsModels: true },
  { value: 'perplexity', label: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', listsModels: false, modelHint: 'sonar' },
  { value: 'xai', label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', listsModels: true },
  {
    value: 'azure',
    label: 'Azure OpenAI',
    kind: 'azure',
    extra: { kind: 'endpoint', label: 'Endpoint', placeholder: 'https://your-resource.openai.azure.com' },
    listsModels: false,
    modelHint: 'your deployment name',
  },
  {
    value: 'bedrock',
    label: 'AWS Bedrock',
    kind: 'bedrock',
    extra: { kind: 'region', label: 'Region', placeholder: 'us-east-1' },
    listsModels: true,
  },
  { value: 'cerebras', label: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', listsModels: true },
  { value: 'fireworks', label: 'Fireworks AI', kind: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', listsModels: true },
  { value: 'huggingface', label: 'Hugging Face', kind: 'openai', baseUrl: 'https://router.huggingface.co/v1', listsModels: true },
  { value: 'ollama', label: 'Ollama (Cloud)', kind: 'openai', baseUrl: 'https://ollama.com/v1', listsModels: true },
  { value: 'sambanova', label: 'SambaNova', kind: 'openai', baseUrl: 'https://api.sambanova.ai/v1', listsModels: true },
  { value: 'vertexai', label: 'Vertex AI', kind: 'vertex', listsModels: false, modelHint: 'gemini-2.5-flash' },
];

export const providerOf = (value: string): AiProvider | undefined => AI_PROVIDERS.find((p) => p.value === value);

export interface AiCredentials {
  provider: string;
  model: string;
  apiKey: string;
  /** Azure: the resource endpoint. Bedrock: the region. Otherwise ''. */
  endpoint: string;
}

export interface ChatRequest {
  system?: string;
  user: string;
  /** Left out of the request when undefined. */
  temperature?: number;
}

/**
 * A provider's error, named like the OpenAI SDK's error classes so the owner sees what they
 * would have seen in Quickly ("AuthenticationError: …").
 */
export class AiProviderError extends Error {
  constructor(
    name: string,
    message: string,
    readonly status?: number,
    /** The provider's `retry-after` header on a refusal, for how long to leave it alone (lib/ai-rest.ts). */
    readonly retryAfter?: string | null,
  ) {
    super(message);
    this.name = name;
  }
}

const AZURE_HOST = /\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i;
const AWS_REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d{1,2}$/;
const ANTHROPIC_MAX_TOKENS = 1024;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/** The Azure resource origin, or null when it is not an https Azure OpenAI host. */
export function azureOrigin(endpoint: string): string | null {
  try {
    const u = new URL(endpoint.trim());
    if (u.protocol !== 'https:' || u.username || u.password || !AZURE_HOST.test(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** The problem with a provider's second setting, or null when it is fine (blank Bedrock region = us-east-1). */
export function endpointProblem(provider: AiProvider, endpoint: string): string | null {
  if (provider.extra?.kind === 'endpoint') {
    if (!endpoint.trim()) return 'Enter the Azure OpenAI endpoint';
    return azureOrigin(endpoint) ? null : 'The endpoint must be https://<resource>.openai.azure.com (or .cognitiveservices.azure.com)';
  }
  if (provider.extra?.kind === 'region') {
    return !endpoint.trim() || AWS_REGION.test(endpoint.trim()) ? null : 'The region looks like us-east-1';
  }
  return null;
}

const bedrockRegion = (endpoint: string) => (AWS_REGION.test(endpoint.trim()) ? endpoint.trim() : 'us-east-1');

function errorName(status: number): string {
  if (status === 400 || status === 422) return 'BadRequestError';
  if (status === 401) return 'AuthenticationError';
  if (status === 403) return 'PermissionDeniedError';
  if (status === 404) return 'NotFoundError';
  if (status === 429) return 'RateLimitError';
  if (status >= 500) return 'InternalServerError';
  return 'APIStatusError';
}

/** The provider's own error text, from the JSON shapes they use, else the start of the body. */
export function providerErrorDetail(body: string): string {
  try {
    const j = JSON.parse(body) as Record<string, any>;
    const candidates = [j?.error?.message, typeof j?.error === 'string' ? j.error : undefined, j?.message, j?.Message, j?.detail, j?.[0]?.error?.message];
    const found = candidates.find((c) => typeof c === 'string' && c.trim());
    if (found) return String(found).trim().slice(0, 400);
  } catch {
    // not JSON
  }
  return body.replace(/\s+/g, ' ').trim().slice(0, 300) || 'no details';
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new AiProviderError('APIError', 'The answer was too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Tests replace this to see the requests without a network. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
export function setAiFetchForTests(f: FetchLike | null): void {
  fetchImpl = f ?? ((url, init) => fetch(url, init));
}

async function call(url: string, opts: { headers: Record<string, string>; body?: unknown; timeoutMs: number }): Promise<any> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: opts.body === undefined ? 'GET' : 'POST',
      headers: { accept: 'application/json', ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const e = err as { name?: string };
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new AiProviderError('APITimeoutError', `No answer within ${Math.round(opts.timeoutMs / 1000)}s`);
    throw new AiProviderError('APIConnectionError', 'Could not reach the provider');
  }
  const text = await readCapped(res, MAX_ANSWER_BYTES);
  if (!res.ok) throw new AiProviderError(errorName(res.status), `Error code: ${res.status} - ${providerErrorDetail(text)}`, res.status, res.headers.get('retry-after'));
  try {
    return JSON.parse(text);
  } catch {
    throw new AiProviderError('APIError', 'The provider answered with something that is not JSON');
  }
}

/** Text from a message `content` that is a string or a list of parts. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

const googleBody = (req: ChatRequest) => ({
  contents: [{ role: 'user', parts: [{ text: req.user }] }],
  ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
  ...(req.temperature === undefined ? {} : { generationConfig: { temperature: req.temperature } }),
});

const googleText = (j: any): string => textOf(j?.candidates?.[0]?.content?.parts);

/** One chat turn: the system prompt (if any) and the user's message. Returns the model's text. */
export async function chatCompletion(c: AiCredentials, req: ChatRequest, timeoutMs = 60_000): Promise<string> {
  const p = providerOf(c.provider);
  if (!p) throw new AiProviderError('BadRequestError', `Unknown provider: ${c.provider}`);
  const temp = req.temperature === undefined ? {} : { temperature: req.temperature };
  const openaiMessages = [...(req.system ? [{ role: 'system', content: req.system }] : []), { role: 'user', content: req.user }];

  switch (p.kind) {
    case 'openai': {
      const j = await call(`${p.baseUrl}/chat/completions`, {
        headers: { authorization: `Bearer ${c.apiKey}` },
        body: { model: c.model, messages: openaiMessages, ...temp },
        timeoutMs,
      });
      return textOf(j?.choices?.[0]?.message?.content);
    }
    case 'azure': {
      const origin = azureOrigin(c.endpoint);
      if (!origin) throw new AiProviderError('BadRequestError', 'The Azure endpoint is not set or is not an Azure OpenAI host');
      // The deployment path with a GA api-version works on every Azure OpenAI resource.
      const j = await call(`${origin}/openai/deployments/${encodeURIComponent(c.model)}/chat/completions?api-version=2024-10-21`, {
        headers: { 'api-key': c.apiKey },
        body: { messages: openaiMessages, ...temp },
        timeoutMs,
      });
      return textOf(j?.choices?.[0]?.message?.content);
    }
    case 'anthropic': {
      const j = await call('https://api.anthropic.com/v1/messages', {
        headers: { 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01' },
        body: {
          model: c.model,
          max_tokens: ANTHROPIC_MAX_TOKENS,
          ...(req.system ? { system: req.system } : {}),
          messages: [{ role: 'user', content: req.user }],
          ...temp,
        },
        timeoutMs,
      });
      return textOf(Array.isArray(j?.content) ? j.content.filter((b: any) => b?.type === 'text') : '');
    }
    case 'gemini': {
      const model = c.model.replace(/^models\//, '');
      const j = await call(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        headers: { 'x-goog-api-key': c.apiKey },
        body: googleBody(req),
        timeoutMs,
      });
      return googleText(j);
    }
    case 'vertex': {
      const model = c.model.replace(/^(publishers\/google\/)?models\//, '');
      const j = await call(`https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`, {
        headers: { 'x-goog-api-key': c.apiKey },
        body: googleBody(req),
        timeoutMs,
      });
      return googleText(j);
    }
    case 'cohere': {
      const j = await call('https://api.cohere.com/v2/chat', {
        headers: { authorization: `Bearer ${c.apiKey}` },
        body: { model: c.model, messages: openaiMessages, ...temp },
        timeoutMs,
      });
      return textOf(Array.isArray(j?.message?.content) ? j.message.content.filter((b: any) => b?.type === 'text') : j?.message?.content);
    }
    case 'bedrock': {
      const region = bedrockRegion(c.endpoint);
      const j = await call(`https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(c.model)}/converse`, {
        headers: { authorization: `Bearer ${c.apiKey}` },
        body: {
          messages: [{ role: 'user', content: [{ text: req.user }] }],
          ...(req.system ? { system: [{ text: req.system }] } : {}),
          ...(req.temperature === undefined ? {} : { inferenceConfig: { temperature: req.temperature } }),
        },
        timeoutMs,
      });
      return textOf(j?.output?.message?.content);
    }
  }
}

export interface AiModel {
  id: string;
  name: string;
}

function models(list: unknown, idOf: (m: any) => unknown, nameOf: (m: any) => unknown): AiModel[] {
  if (!Array.isArray(list)) throw new AiProviderError('APIError', 'The provider did not return a model list');
  const seen = new Set<string>();
  const out: AiModel[] = [];
  for (const m of list) {
    const id = idOf(m);
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    const name = nameOf(m);
    out.push({ id, name: typeof name === 'string' && name.trim() ? name.trim() : id });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The provider's models, for the model picker. Throws an AiProviderError the caller shows. */
export async function listModels(c: Pick<AiCredentials, 'provider' | 'apiKey' | 'endpoint'>, timeoutMs = 30_000): Promise<AiModel[]> {
  const p = providerOf(c.provider);
  if (!p) throw new AiProviderError('BadRequestError', `Unknown provider: ${c.provider}`);
  if (!p.listsModels) throw new AiProviderError('NotFoundError', `${p.label} does not list its models over the API; type the model name`);
  switch (p.kind) {
    case 'openai': {
      const j = await call(`${p.baseUrl}/models`, { headers: { authorization: `Bearer ${c.apiKey}` }, timeoutMs });
      // Together answers with a bare array; the others with { data: [...] }.
      return models(Array.isArray(j) ? j : j?.data, (m) => m?.id, (m) => m?.name ?? m?.display_name);
    }
    case 'anthropic': {
      const j = await call('https://api.anthropic.com/v1/models?limit=1000', {
        headers: { 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01' },
        timeoutMs,
      });
      return models(j?.data, (m) => m?.id, (m) => m?.display_name);
    }
    case 'gemini': {
      const j = await call('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': c.apiKey }, timeoutMs });
      const chat = Array.isArray(j?.models)
        ? j.models.filter((m: any) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
        : j?.models;
      return models(chat, (m) => (typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : null), (m) => m?.displayName);
    }
    case 'cohere': {
      const j = await call('https://api.cohere.com/v1/models?endpoint=chat&page_size=1000', { headers: { authorization: `Bearer ${c.apiKey}` }, timeoutMs });
      return models(j?.models, (m) => m?.name, (m) => m?.name);
    }
    case 'bedrock': {
      const region = bedrockRegion(c.endpoint);
      const j = await call(`https://bedrock.${region}.amazonaws.com/foundation-models?byOutputModality=TEXT`, {
        headers: { authorization: `Bearer ${c.apiKey}` },
        timeoutMs,
      });
      return models(j?.modelSummaries, (m) => m?.modelId, (m) => m?.modelName);
    }
    default:
      throw new AiProviderError('NotFoundError', `${p.label} does not list its models over the API; type the model name`);
  }
}

/** "Type: message" with the key replaced by ***, at most 500 characters (Quickly's last_error). */
export function providerErrorText(err: unknown, apiKey: string): string {
  const e = err as { name?: string; message?: string };
  let text = `${e?.name ?? 'Error'}: ${e?.message ?? String(err)}`;
  if (apiKey) text = text.split(apiKey).join('***');
  return text.slice(0, 500);
}
