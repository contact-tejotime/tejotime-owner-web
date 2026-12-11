"use client";

/**
 * Browser calls for MailCRM. Everything goes through the same-origin BFF proxy
 * (app/api/mailcrm/[...path]/route.ts), which attaches the admin token; the backend decides who
 * may (owner only). A non-2xx answer becomes a McError carrying the API's code, message and
 * details.
 */

export class McError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly details: { field?: string; rule?: string; message?: string }[] | null,
  ) {
    super(message);
    this.name = "McError";
  }

  /** The SMTP cooldown's wait, in seconds, from a 429 COOLDOWN answer. */
  get retryAfter(): number | null {
    const d = this.details?.find((x) => x.field === "retryAfter");
    const n = d?.message ? Number(d.message) : NaN;
    return Number.isFinite(n) ? n : null;
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type Query = Record<string, string | number | boolean | undefined>;

/** `/api/mailcrm/<path>?<query>`, leaving out empty values. Also the href of a download. */
export function mcUrl(path: string, query?: Query): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") qs.set(k, String(v));
  return `/api/mailcrm/${path}${qs.size ? `?${qs}` : ""}`;
}

async function readAnswer<T>(res: Response): Promise<T> {
  const json = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string; details?: McError["details"] };
  };
  if (!res.ok) {
    const e = json.error ?? {};
    throw new McError(e.message || `HTTP ${res.status}`, res.status, e.code ?? null, e.details ?? null);
  }
  return json as T;
}

export async function mcFetch<T>(path: string, init?: { method?: Method; body?: unknown; query?: Query }): Promise<T> {
  const res = await fetch(mcUrl(path, init?.query), {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  return readAnswer<T>(res);
}

/** A CSV file sent as the raw request body (the backend's import endpoints take text/csv). */
export async function mcUploadCsv<T>(path: string, file: Blob, query?: Query): Promise<T> {
  const res = await fetch(mcUrl(path, query), {
    method: "POST",
    headers: { "content-type": "text/csv" },
    body: file,
    cache: "no-store",
  });
  return readAnswer<T>(res);
}

/** A file of any kind as the raw request body (restoring a backup: application/octet-stream). */
export async function mcUploadFile<T>(path: string, file: Blob, contentType = "application/octet-stream"): Promise<T> {
  const res = await fetch(mcUrl(path), { method: "POST", headers: { "content-type": contentType }, body: file, cache: "no-store" });
  return readAnswer<T>(res);
}

/**
 * A POST whose answer is a file (a backup download): the bytes and the name the API gave it. An
 * error answer is JSON as usual and becomes a McError.
 */
export async function mcDownload(path: string, body?: unknown): Promise<{ blob: Blob; filename: string | null }> {
  const res = await fetch(mcUrl(path), {
    method: "POST",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (!res.ok || (res.headers.get("content-type") ?? "").includes("application/json")) {
    await readAnswer(res);
    throw new McError(`HTTP ${res.status}`, res.status, null, null);
  }
  const cd = res.headers.get("content-disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(cd)?.[1] ?? null;
  return { blob: await res.blob(), filename };
}

/** Hands a blob to the browser as a download. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
