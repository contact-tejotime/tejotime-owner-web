import { NextRequest, NextResponse } from "next/server";
import { getAdminToken } from "@/lib/session";
import { TAGS, revalidateTags } from "@/lib/server-api";
import { t, format } from "@/i18n";

/**
 * WhatsApp Messaging's browser calls (docs/whatsapp-marketing.md): one same-origin proxy for
 * `/admin/whatsapp/*`, attaching the admin token server-side like every other route here.
 *
 * It forwards only to `/admin/whatsapp/...`: each path segment must be a plain id or word, so a
 * `..` can never walk it onto another admin endpoint. Who may use it is the backend's call — every
 * route behind it is owner-only (403 for an employee), and that 403 is passed straight through.
 */
const BACKEND = process.env.BACKEND_API_BASE_URL ?? "http://localhost:8080/api/v1";
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

type Ctx = { params: Promise<{ path: string[] }> };

async function proxy(req: NextRequest, ctx: Ctx, method: "GET" | "POST" | "PUT"): Promise<NextResponse> {
  const { path } = await ctx.params;
  if (!path.length || !path.every((s) => SEGMENT.test(s))) {
    return NextResponse.json({ error: { message: t.notFound.title } }, { status: 404 });
  }

  const token = await getAdminToken();
  if (!token) return NextResponse.json({ error: { message: t.api.notAuthenticated } }, { status: 401 });

  let body: string | undefined;
  if (method !== "GET") {
    try {
      body = JSON.stringify(await req.json());
    } catch {
      return NextResponse.json({ error: { message: t.api.invalidJson } }, { status: 400 });
    }
  }

  let res: Response;
  try {
    res = await fetch(`${BACKEND}/admin/whatsapp/${path.join("/")}${req.nextUrl.search}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body,
      cache: "no-store",
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : t.api.failedToReach;
    return NextResponse.json(
      { error: { message: format(t.api.backendUnreachable, { backend: BACKEND, message }) } },
      { status: 502 },
    );
  }

  const json = await res.json().catch(() => ({}));
  // A send, retry or number change moves the failed count (sidebar badge) and the store card.
  if (res.ok && method !== "GET") revalidateTags(TAGS.whatsapp);
  return NextResponse.json(json, { status: res.status });
}

export async function GET(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "GET");
}

export async function POST(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "POST");
}

export async function PUT(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "PUT");
}
