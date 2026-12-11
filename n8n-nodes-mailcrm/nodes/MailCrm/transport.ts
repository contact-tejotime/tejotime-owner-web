import { NodeApiError } from 'n8n-workflow';
import type {
  IDataObject,
  IExecuteFunctions,
  IHttpRequestMethods,
  IHttpRequestOptions,
  ILoadOptionsFunctions,
  JsonObject,
} from 'n8n-workflow';

/** Anything that can call the API: a running node, or a dropdown being filled. */
export type ApiContext = IExecuteFunctions | ILoadOptionsFunctions;

export interface RequestExtras {
  qs?: IDataObject;
  /** JSON body; with `contentType`, sent as it is (a CSV file). */
  body?: unknown;
  contentType?: string;
  /** Answer as bytes, with the file name the API gave (exports and backup downloads). */
  binary?: boolean;
}

export interface BinaryAnswer {
  data: Buffer;
  fileName: string | null;
  mimeType: string;
}

/** Query values the API would refuse or read as text: empty strings and undefined are left out. */
function cleanQuery(qs: IDataObject | undefined): IDataObject | undefined {
  if (!qs) return undefined;
  const out: IDataObject = {};
  for (const [k, v] of Object.entries(qs)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = typeof v === 'boolean' ? String(v) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseMaybeJson(v: unknown): unknown {
  // A download that failed answers JSON as bytes.
  if (v instanceof ArrayBuffer) return parseMaybeJson(Buffer.from(v));
  if (typeof v !== 'string') return Buffer.isBuffer(v) ? parseMaybeJson(v.toString('utf8')) : v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** MailCRM answers errors as `{error: {code, message, details}}`; this finds them wherever the HTTP helper put the body. */
function apiError(error: unknown): { message?: string; description?: string; status?: number } {
  const e = error as {
    httpCode?: string;
    response?: { status?: number; data?: unknown; body?: unknown };
    cause?: { response?: { status?: number; data?: unknown } };
    context?: { data?: unknown };
    error?: unknown;
  };
  // A bare HTTP error has the body on `response`; one n8n has wrapped keeps it on `cause` (and, when
  // it was JSON, a copy in `context.data`).
  const raw = e?.response?.data ?? e?.response?.body ?? e?.cause?.response?.data ?? e?.context?.data ?? e?.error;
  const body = parseMaybeJson(raw) as { error?: { code?: string; message?: string; details?: { field?: string; message?: string }[] } } | undefined;
  const err = body && typeof body === 'object' ? body.error : undefined;
  const status = e?.response?.status ?? e?.cause?.response?.status ?? (e?.httpCode ? Number(e.httpCode) : undefined);
  if (!err?.message) return { status };
  const details = (err.details ?? []).map((d) => (d.field ? `${d.field}: ${d.message ?? ''}` : (d.message ?? ''))).filter(Boolean);
  return {
    status,
    message: err.code ? `${err.message} (${err.code})` : err.message,
    description: details.length ? details.join('\n') : undefined,
  };
}

function fileNameFrom(disposition: unknown): string | null {
  const v = String(disposition ?? '');
  const star = /filename\*=UTF-8''([^;]+)/i.exec(v);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim());
    } catch {
      /* fall back to the plain name */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(v);
  return plain ? plain[1]!.trim() : null;
}

/** One MailCRM API call, authenticated with the node's credentials (the API key and its address). */
export async function apiRequest(ctx: ApiContext, method: IHttpRequestMethods, path: string, extras: RequestExtras = {}): Promise<any> {
  const options: IHttpRequestOptions = { method, url: path, qs: cleanQuery(extras.qs), json: true };
  if (extras.contentType) {
    options.json = false;
    options.headers = { 'content-type': extras.contentType };
    options.body = extras.body as string | Buffer;
  } else if (extras.body !== undefined) {
    options.body = extras.body as IDataObject;
  }
  if (extras.binary) {
    options.json = false;
    options.encoding = 'arraybuffer';
    options.returnFullResponse = true;
  }
  try {
    const answer = await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'mailCrmApi', options);
    if (extras.binary) {
      const full = answer as { body: ArrayBuffer | Buffer; headers: Record<string, string> };
      return {
        data: Buffer.isBuffer(full.body) ? full.body : Buffer.from(full.body),
        fileName: fileNameFrom(full.headers?.['content-disposition']),
        mimeType: String(full.headers?.['content-type'] ?? 'application/octet-stream').split(';')[0]!.trim(),
      } satisfies BinaryAnswer;
    }
    return extras.contentType ? parseMaybeJson(answer) : answer;
  } catch (error) {
    const { message, description, status } = apiError(error);
    const wrapped = new NodeApiError(ctx.getNode(), error as JsonObject, {
      ...(message ? { message } : {}),
      ...(description ? { description } : {}),
      ...(status ? { httpCode: String(status) } : {}),
    });
    // n8n's request helper already throws a NodeApiError, and the constructor then hands that same
    // error back untouched: put MailCRM's own message on it, not n8n's generic "Bad request".
    if (wrapped === error) {
      if (message) wrapped.message = message;
      if (description) wrapped.description = description;
    }
    throw wrapped;
  }
}

/**
 * Every item of a list the API pages through (`page` / `pageSize`, answering `{items, total}`), or
 * the first `limit` of them.
 */
export async function apiRequestAllPages(
  ctx: IExecuteFunctions,
  path: string,
  qs: IDataObject,
  { returnAll, limit, pageSize = 200 }: { returnAll: boolean; limit: number; pageSize?: number },
): Promise<IDataObject[]> {
  const out: IDataObject[] = [];
  const size = returnAll ? pageSize : Math.min(pageSize, Math.max(1, limit));
  for (let page = 1; ; page++) {
    const answer = (await apiRequest(ctx, 'GET', path, { qs: { ...qs, page, pageSize: size } })) as { items?: IDataObject[]; total?: number };
    const items = answer.items ?? [];
    out.push(...items);
    if (!returnAll && out.length >= limit) return out.slice(0, limit);
    if (items.length < size || (typeof answer.total === 'number' && out.length >= answer.total)) return out;
  }
}
