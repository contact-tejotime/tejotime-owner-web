import { cache } from "react";
import { unstable_cache, revalidateTag } from "next/cache";
import { redirect } from "next/navigation";
import { headers as requestHeaders } from "next/headers";
import { getAdminToken, readSession } from "./session";
import { forwardedClientIp, MAILCRM_CLIENT_IP_HEADER } from "./client-ip";
import type {
  Category,
  AdminMe,
  AdminTeamMember,
  InquiriesResponse,
  PlatformOverview,
  StoreAnalytics,
  StoreCommission,
  StoreDetail,
  StoreDraft,
  StoreDraftListItem,
  StoreListItem,
  StoreListItemWithMetrics,
  StoreWhatsApp,
  VisitsResponse,
  WhatsAppBatch,
  WhatsAppFailedMessage,
  WhatsAppMessage,
  WhatsAppTemplatesResponse,
} from "./types";

/**
 * Server-only read helpers — only ever imported by server components, so the admin JWT
 * never reaches the browser. On failure (backend down, or 401 from an expired token) they
 * degrade to empty/null so the panel still renders instead of crashing.
 */
const BACKEND = process.env.BACKEND_API_BASE_URL ?? "http://localhost:8080/api/v1";

// Fail loudly (in logs) rather than silently pointing production at localhost.
if (!process.env.BACKEND_API_BASE_URL && process.env.NODE_ENV === "production") {
  console.error(
    "[server-api] BACKEND_API_BASE_URL is not set in production — falling back to localhost; all admin reads will fail.",
  );
}

/** Abort a backend read that hangs instead of blocking the server render forever. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Cache windows (seconds) per data kind — "Balanced" profile. Your own edits are
 * reflected instantly via revalidateTag() in the mutation routes; these windows
 * only bound drift from live customer traffic between edits.
 */
const TTL = {
  businesses: 300, // store list / detail — 5 min
  lookups: 3600, // category master data — 1 hr
  analytics: 60, // dashboard KPIs / store analytics — 1 min
  activity: 120, // visits / commission — 2 min
} as const;

/** Cache-invalidation tags. revalidateTag(<tag>) in a mutation route refreshes them. */
export const TAGS = {
  businesses: "businesses",
  lookups: "lookups",
  analytics: "analytics",
  visits: "visits",
  admins: "admins",
  drafts: "drafts",
  whatsapp: "whatsapp",
  business: (id: string) => `business:${id}`,
} as const;

/**
 * Immediately invalidate one or more cache tags — call from mutation route handlers after a
 * successful write so the next read is fresh. `updateTag` is Server-Action-only, so this has to
 * be `revalidateTag`, and the second arg MUST be `{ expire: 0 }`, not the string `"max"`. `"max"`
 * looks like "revalidate fully" but is Next's built-in LONGEST cache-life profile (`stale: 5min,
 * revalidate: 30d, expire: 365d` — see `next/dist/server/config-shared.js`). Next's own
 * `revalidate()` only flags the current request for "read your own write" when the resolved
 * profile's `expire` is exactly `0` (`next/dist/server/web/spec-extension/revalidate.js`); with
 * `"max"` the tag was still queued for eventual revalidation, but the very next
 * `router.refresh()` after a save had no guarantee of seeing it — a save needed a manual reload
 * to show up. An object profile is used as-is, no `next.config` / cacheComponents changes needed.
 */
export function revalidateTags(...tags: string[]) {
  for (const t of tags) revalidateTag(t, { expire: 0 });
}

/**
 * Shared read helper. The backend response is stored in the Next Data Cache keyed
 * by `path` and refreshed after `revalidate` seconds (or immediately when one of
 * its `tags` is revalidated). The admin JWT is read *outside* the cached function
 * (unstable_cache forbids cookies() inside it) and passed via closure.
 *
 * The cache key includes WHO is asking. Since roles landed, `/admin/businesses` no longer
 * returns the same rows to everyone — an owner sees the platform, an employee sees only the
 * stores they created — so a key of `[path]` alone would serve the first caller's response to
 * every other admin. That is a cross-tenant data leak, not a stale-cache annoyance. Keying by
 * mobile costs one cache entry per admin, which is nothing next to being wrong.
 *
 * Tags are unaffected by the key, so revalidateTag() still clears every admin's copy at once.
 *
 * Failures throw inside the cached fn so they are NOT cached (we retry next time);
 * the outer catch degrades to null and, on 401, redirects to /login.
 */
async function get<T>(path: string, tags: string[], revalidate: number): Promise<T | null> {
  const token = await getAdminToken();
  const who = readSession(token)?.mobile ?? "anon";
  const load = unstable_cache(
    async (): Promise<T> => {
      const res = await fetch(`${BACKEND}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401) throw new Error("UNAUTHORIZED");
      if (!res.ok) throw new Error(`status-${res.status}`);
      return (await res.json()) as T;
    },
    [path, who], // cache key — scoped per admin, see above
    { tags, revalidate },
  );

  try {
    return await load();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // redirect() throws NEXT_REDIRECT (handled by Next); keep it out of the cached fn.
    if (msg === "UNAUTHORIZED") redirect("/login");
    console.error(`[server-api] GET ${path}: ${msg}`);
    return null;
  }
}

/**
 * Like `get`, but bypasses the Next Data Cache entirely. Use for data written by
 * something other than this app's own mutation routes (e.g. a public-facing API),
 * where there's no revalidateTag() call to keep a cached copy fresh.
 */
async function getFresh<T>(path: string): Promise<T | null> {
  const token = await getAdminToken();
  let unauthorized = false;
  try {
    const res = await fetch(`${BACKEND}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
    if (res.status === 401) {
      unauthorized = true;
      throw new Error("UNAUTHORIZED");
    }
    if (!res.ok) throw new Error(`status-${res.status}`);
    return (await res.json()) as T;
  } catch (e) {
    // redirect() throws NEXT_REDIRECT (handled by Next); keep it out of the try/catch.
    if (unauthorized) redirect("/login");
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[server-api] GET ${path}: ${msg}`);
    return null;
  }
}

/**
 * The signed-in admin, including their role.
 *
 * Read fresh on every render. It gates which navigation renders, so a promotion or a deactivation
 * has to show up on the very next page render: a 5-minute stale window here would leave a demoted
 * employee looking at Billing and Inquiries links. React's cache() makes it one request per render,
 * however many layouts and pages ask.
 *
 * When the read FAILS (a 429, a 5xx, a timeout; a 401 still goes to /login), the answer this
 * session last got, up to LAST_ME_TTL_MS old, stands in. Before 2026-12-04 a failure was null, and
 * null reads as "not the owner": the platform owner, back from WACRM, got a 404 on WACRM and lost
 * Team, Billing, Inquiries and WACRM from the sidebar until the backend answered again (it was
 * refusing the admin panel's server with 429s, see backend globalKey). Only a SUCCESSFUL answer is
 * remembered, so a demotion still shows on the next render that reaches the backend, and every
 * backend call checks the role again whatever the panel shows.
 */
export const getMe = cache(async (): Promise<AdminMe | null> => {
  const token = await getAdminToken();
  const me = await getFresh<AdminMe>("/admin/me");
  if (!token) return me;
  if (me) {
    rememberMe(token, me);
    return me;
  }
  const known = lastMe.get(token);
  return known && known.until > Date.now() ? known.me : null;
});

const LAST_ME_TTL_MS = 10 * 60_000;
const LAST_ME_MAX = 200;
/** Per session token: one entry per signed-in admin, a handful in practice. */
const lastMe = new Map<string, { me: AdminMe; until: number }>();

function rememberMe(token: string, me: AdminMe) {
  lastMe.delete(token); // re-inserted below, so the Map's order stays oldest-first
  if (lastMe.size >= LAST_ME_MAX) {
    const now = Date.now();
    for (const [key, entry] of lastMe) if (entry.until <= now) lastMe.delete(key);
    const oldest = lastMe.keys().next();
    if (lastMe.size >= LAST_ME_MAX && !oldest.done) lastMe.delete(oldest.value);
  }
  lastMe.set(token, { me, until: Date.now() + LAST_ME_TTL_MS });
}

/** Owner-only. Returns null for an employee, whose 403 the read helper degrades to null. */
export async function listAdmins(): Promise<AdminTeamMember[]> {
  const json = await get<{ data: AdminTeamMember[] }>("/admin/admins", [TAGS.admins], TTL.activity);
  return json?.data ?? [];
}

async function listAllBusinesses(): Promise<StoreListItem[]> {
  const json = await get<{ data: StoreListItem[] }>("/admin/businesses", [TAGS.businesses], TTL.businesses);
  // The demo/example store is viewable only via the sidebar "View demo store" link — hide it
  // from the manageable Stores list so it isn't treated like a real store.
  return (json?.data ?? []).filter((s) => s.slug !== "demo-store");
}

/**
 * The platform's stores — WITHOUT the nine homepage demo stores (`isDemo`), which are TejoTime's
 * own showcase. Everything built on this (sidebar Stores group, Reports, the dashboard's
 * customer chart) therefore leaves them out; they are listed on their own via listDemoBusinesses.
 */
export async function listBusinesses(): Promise<StoreListItem[]> {
  return (await listAllBusinesses()).filter((s) => !s.isDemo);
}

/** The homepage demo stores, for their own "Demo stores" group. Same cached request as above. */
export async function listDemoBusinesses(): Promise<StoreListItem[]> {
  return (await listAllBusinesses()).filter((s) => s.isDemo);
}

/**
 * The signed-in admin's parked Create store forms, newest first. Private to them — the backend
 * scopes by admin id, and `get` keys the cache by admin too, so nobody sees another's drafts.
 * Cached like the store list; every draft write revalidates `TAGS.drafts`.
 */
export async function listStoreDrafts(): Promise<StoreDraftListItem[]> {
  const json = await get<{ data: StoreDraftListItem[] }>("/admin/store-drafts", [TAGS.drafts], TTL.businesses);
  return json?.data ?? [];
}

/** Always fresh: an open draft must show what was last saved, not a 5-minute-old copy. */
export async function getStoreDraft(id: string): Promise<StoreDraft | null> {
  return getFresh<StoreDraft>(`/admin/store-drafts/${encodeURIComponent(id)}`);
}

export async function listLookups(type: string): Promise<Category[]> {
  const json = await get<{ data: Category[] }>(
    `/admin/lookups?type=${encodeURIComponent(type)}`,
    [TAGS.lookups],
    TTL.lookups,
  );
  return json?.data ?? [];
}

export async function getBusinessDetail(id: string): Promise<StoreDetail | null> {
  // Always fresh — a cached detail for a deleted/reset store renders an editable ghost
  // form that then 404s on save ("Store not found"). List/metrics can stay cached; the
  // edit form and store hub header must match the live DB.
  return getFresh<StoreDetail>(`/admin/businesses/${id}`);
}

// ---- Analytics reads (all degrade to null/empty like the helpers above) ----

async function listAllBusinessesWithMetrics(): Promise<StoreListItemWithMetrics[]> {
  const json = await get<{ data: StoreListItemWithMetrics[] }>(
    "/admin/businesses?withMetrics=1",
    [TAGS.businesses, TAGS.analytics],
    TTL.analytics,
  );
  return (json?.data ?? []).filter((s) => s.slug !== "demo-store");
}

/** Stores table, Billing and the dashboard — homepage demo stores left out (see listBusinesses). */
export async function listBusinessesWithMetrics(): Promise<StoreListItemWithMetrics[]> {
  return (await listAllBusinessesWithMetrics()).filter((s) => !s.isDemo);
}

/** The "Demo stores" section under the stores table. */
export async function listDemoBusinessesWithMetrics(): Promise<StoreListItemWithMetrics[]> {
  return (await listAllBusinessesWithMetrics()).filter((s) => s.isDemo);
}

export async function getPlatformOverview(): Promise<PlatformOverview | null> {
  return get<PlatformOverview>("/admin/analytics/overview", [TAGS.analytics, TAGS.businesses], TTL.analytics);
}

export async function getStoreAnalytics(id: string, range: "30d" | "90d"): Promise<StoreAnalytics | null> {
  return get<StoreAnalytics>(
    `/admin/businesses/${id}/analytics?range=${range}`,
    [TAGS.analytics, TAGS.business(id)],
    TTL.analytics,
  );
}

export async function listStoreVisits(id: string, from?: string, to?: string): Promise<VisitsResponse | null> {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return get<VisitsResponse>(
    `/admin/businesses/${id}/visits${qs ? `?${qs}` : ""}`,
    [TAGS.visits, TAGS.business(id)],
    TTL.activity,
  );
}

/** The store's commission by stylist for the same window as its visit ledger. Read-only. */
export async function getStoreCommission(id: string, from?: string, to?: string): Promise<StoreCommission | null> {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return get<StoreCommission>(
    `/admin/businesses/${id}/commission${qs ? `?${qs}` : ""}`,
    [TAGS.visits, TAGS.business(id)],
    TTL.activity,
  );
}

export async function listInquiries(from?: string, to?: string): Promise<InquiriesResponse | null> {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return getFresh<InquiriesResponse>(`/admin/inquiries${qs ? `?${qs}` : ""}`);
}

// ---- WhatsApp Messaging (owner-only; an employee's 403 degrades to null/empty) ----

/** The configured templates and whether this server can send. No database behind it. */
export async function getWhatsAppTemplates(): Promise<WhatsAppTemplatesResponse | null> {
  return getFresh<WhatsAppTemplatesResponse>("/admin/whatsapp/templates");
}

/**
 * The sidebar badge. Cached for a minute: failures also arrive on Meta's webhook, which no
 * mutation route here can revalidate, so a short window is the freshness bound.
 */
export async function getWhatsAppFailedCount(): Promise<number> {
  const json = await get<{ count: number }>("/admin/whatsapp/failed/count", [TAGS.whatsapp], 60);
  return json?.count ?? 0;
}

function query(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export async function listWhatsAppBatches(filters: {
  template?: string;
  from?: string;
  to?: string;
  status?: string;
}): Promise<WhatsAppBatch[]> {
  const json = await getFresh<{ data: WhatsAppBatch[] }>(`/admin/whatsapp/batches${query(filters)}`);
  return json?.data ?? [];
}

export async function getWhatsAppBatch(id: string): Promise<WhatsAppBatch | null> {
  return getFresh<WhatsAppBatch>(`/admin/whatsapp/batches/${encodeURIComponent(id)}`);
}

export async function listWhatsAppBatchMessages(id: string, status?: string): Promise<WhatsAppMessage[]> {
  const json = await getFresh<{ data: WhatsAppMessage[] }>(
    `/admin/whatsapp/batches/${encodeURIComponent(id)}/messages${query({ status })}`,
  );
  return json?.data ?? [];
}

export async function listWhatsAppFailed(filters: { template?: string; from?: string; to?: string }): Promise<WhatsAppFailedMessage[]> {
  const json = await getFresh<{ data: WhatsAppFailedMessage[] }>(`/admin/whatsapp/failed${query(filters)}`);
  return json?.data ?? [];
}

/** The WhatsApp card on a store's Overview. */
export async function getStoreWhatsApp(id: string): Promise<StoreWhatsApp | null> {
  return getFresh<StoreWhatsApp>(`/admin/whatsapp/businesses/${encodeURIComponent(id)}/messages`);
}

/**
 * A MailCRM read for a server-rendered page (docs/mailcrm.md). Unlike `getFresh` it keeps the
 * failure, because a MailCRM page explains it rather than showing an empty list (a backend that
 * predates MailCRM answers 404).
 * Never cached: mailbox state changes with every send, and other admins don't share it.
 */
export type MailcrmRead<T> = { ok: true; data: T } | { ok: false; status: number; code: string | null; message: string };

export async function getMailcrm<T>(path: string): Promise<MailcrmRead<T>> {
  const token = await getAdminToken();
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  // The browser's address, for the known-IP list (src/lib/client-ip.ts).
  const ip = forwardedClientIp(await requestHeaders());
  if (ip) headers[MAILCRM_CLIENT_IP_HEADER] = ip;
  let res: Response;
  try {
    res = await fetch(`${BACKEND}/admin/mailcrm/${path}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[server-api] GET /admin/mailcrm/${path}: ${message}`);
    return { ok: false, status: 502, code: "BACKEND_UNREACHABLE", message };
  }
  if (res.status === 401) redirect("/login");
  const json = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    return { ok: false, status: res.status, code: json.error?.code ?? null, message: json.error?.message ?? `HTTP ${res.status}` };
  }
  return { ok: true, data: json };
}
