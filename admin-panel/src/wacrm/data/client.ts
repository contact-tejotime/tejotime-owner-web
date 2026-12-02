/**
 * WACRM's one way to the backend (docs/wacrm.md): the admin panel's same-origin proxy,
 * `/api/wacrm/*` → `/api/v1/admin/wacrm/*`, which attaches the admin token. Replaces the CRM's
 * Supabase client.
 *
 * It answers `{ data, error }` the way supabase-js did, so the CRM's screens keep their
 * `if (error) toast.error(...)` handling. It never throws: a network failure is an error too.
 * A 401 means the admin session ended, so the browser goes to the panel's login.
 */

export interface WacrmError {
  /** HTTP status; 0 when the request never got an answer. */
  status: number;
  /** The backend's error code (`TEMPLATE_PROTECTED`, `VALIDATION`…), when it sent one. */
  code: string | null;
  message: string;
  details?: unknown;
}

export type WacrmResult<T> = { data: T; error: null } | { data: null; error: WacrmError };

type Query = Record<string, string | number | boolean | null | undefined | ReadonlyArray<string | number>>;

export interface WacrmRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  /** Arrays are sent as repeated keys (`tagIds=a&tagIds=b`); null/undefined are left out. */
  query?: Query;
  signal?: AbortSignal;
}

export const WACRM_API = "/api/wacrm";

export function wacrmUrl(path: string, query?: Query): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) qs.append(key, String(v));
    else qs.set(key, String(value));
  }
  const s = qs.toString();
  return `${WACRM_API}${path.startsWith("/") ? path : `/${path}`}${s ? `?${s}` : ""}`;
}

let redirecting = false;

export async function wacrmFetch<T>(path: string, req: WacrmRequest = {}): Promise<WacrmResult<T>> {
  const method = req.method ?? "GET";
  let res: Response;
  try {
    res = await fetch(wacrmUrl(path, req.query), {
      method,
      headers: req.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
      signal: req.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      return { data: null, error: { status: 0, code: "ABORTED", message: "Request cancelled" } };
    }
    return {
      data: null,
      error: { status: 0, code: "NETWORK", message: e instanceof Error ? e.message : "Network error" },
    };
  }

  if (res.status === 401 && typeof window !== "undefined" && !redirecting) {
    redirecting = true;
    window.location.href = "/login";
  }

  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    // The proxy answers errors in the CRM's shape: { error: "<message>", code, details }.
    const body = (json && typeof json === "object" ? json : {}) as { error?: unknown; code?: string | null; details?: unknown };
    return {
      data: null,
      error: {
        status: res.status,
        code: body.code ?? null,
        message: typeof body.error === "string" && body.error ? body.error : `Request failed (${res.status})`,
        details: body.details,
      },
    };
  }
  return { data: (json ?? {}) as T, error: null };
}

/** The same, throwing the error's message instead: for code that already sat in a try/catch. */
export async function wacrmFetchOrThrow<T>(path: string, req: WacrmRequest = {}): Promise<T> {
  const { data, error } = await wacrmFetch<T>(path, req);
  if (error) throw new WacrmRequestError(error);
  return data;
}

export class WacrmRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(error: WacrmError) {
    super(error.message);
    this.name = "WacrmRequestError";
    this.status = error.status;
    this.code = error.code;
  }
}
