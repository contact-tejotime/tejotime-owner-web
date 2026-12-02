"use client";

import type { WhatsAppStoreFilters } from "@/lib/types";

/**
 * Browser calls for WhatsApp Messaging. Everything goes through the same-origin BFF proxy
 * (app/api/whatsapp/[...path]/route.ts), which attaches the admin token; the backend decides who
 * may (owner only). A non-2xx answer becomes an Error carrying the API's own message.
 */
export async function waFetch<T>(path: string, init?: { method?: "GET" | "POST" | "PUT"; body?: unknown }): Promise<T> {
  const res = await fetch(`/api/whatsapp/${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json as T;
}

/** The filter form → the API's string map: blank fields dropped. */
export function cleanFilters(f: WhatsAppStoreFilters): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) if (typeof v === "string" && v.trim() !== "") out[k] = v.trim();
  // "Not messaged in X days" means nothing without X.
  if (out.messaged === "notInDays" && !out.days) delete out.messaged;
  if (out.messaged !== "notInDays") delete out.days;
  // "Already got this template" is about a template; without one it is no filter.
  if (!out.template) delete out.receivedTemplate;
  return out;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
