import express from 'express';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The general limits count only requests that fail with the caller's error (client, 2026-12-04),
 * and the global ceiling's failures are counted per signed-in account, not per address.
 *
 * The bug this began with: the admin panel, owner-web and the store pages run on one host, so every
 * call they make for their users arrives from ONE address. Keyed by IP and counting every request,
 * their combined traffic spent one bucket of 600 a minute; past it the platform owner's `/admin/me`
 * got a 429, the admin panel read "not the owner", and WACRM answered 404 while the sidebar hid
 * Team, Billing, Inquiries and WACRM. Now a request that works never uses up the limit.
 *
 * Every request here comes from the same IP (supertest's loopback), like the shared host's.
 * The real limiter module; no DB and no server.
 */

const SECRET = 'test-access-secret';

const owner = (sub: string) => jwt.sign({ sub, typ: 'access', bid: 'b1', role: 'owner' }, SECRET, { expiresIn: 900 });
const admin = (sub: string) => jwt.sign({ sub, typ: 'admin' }, SECRET, { expiresIn: 3600 });

describe('general rate limits', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };
  // One server per case. Given a bare app, supertest opens a new server for every request, and with
  // hundreds in flight a few answered from the wrong one (a 404 for a route that exists).
  let server: Server;

  beforeEach(async () => {
    // A fresh limiter module, and so a fresh in-memory store, for every case.
    vi.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
      S3_ENDPOINT: 'https://example.storageapi.dev',
      S3_ACCESS_KEY_ID: 'test-access-key-id',
      S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
      S3_BUCKET: 'test-bucket',
      JWT_ACCESS_SECRET: SECRET,
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
      TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
    };
    const { limiters } = await import('../../src/middleware/rate-limit');
    const app = express();
    app.use(limiters.global);
    // Each answer a route might give: success, the caller's errors, the API's own error.
    app.get('/ok', (_req, res) => void res.json({ ok: true }));
    app.get('/401', (_req, res) => void res.status(401).json({}));
    app.get('/404', (_req, res) => void res.status(404).json({}));
    app.get('/500', (_req, res) => void res.status(500).json({}));
    // publicRead (60 a minute), the store pages' limit, the same way.
    app.get('/public/ok', limiters.publicRead, (_req, res) => void res.json({ ok: true }));
    app.get('/public/404', limiters.publicRead, (_req, res) => void res.status(404).json({}));
    server = app.listen(0);
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await new Promise((done) => server.close(done));
  });

  /** `n` requests to `path` with this Authorization header (or none), 50 at a time; their statuses. */
  async function spend(n: number, path: string, auth?: string): Promise<number[]> {
    const statuses: number[] = [];
    for (let done = 0; done < n; done += 50) {
      const batch = Array.from({ length: Math.min(50, n - done) }, () => {
        const r = request(server).get(path);
        return (auth ? r.set('authorization', auth) : r).then((res) => res.status);
      });
      statuses.push(...(await Promise.all(batch)));
    }
    return statuses;
  }

  const tally = (statuses: number[]) => statuses.reduce<Record<number, number>>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});

  it('requests that work are never limited, signed in or not', async () => {
    expect(tally(await spend(800, '/ok', `Bearer ${admin('919399385943')}`))).toEqual({ 200: 800 });
    expect(tally(await spend(800, '/ok'))).toEqual({ 200: 800 });
  });

  it("the caller's errors count: after 600 refused tokens or unknown ids, the address gets 429", async () => {
    const refused = await spend(601, '/401');
    expect(refused.filter((s) => s === 401)).toHaveLength(600);
    expect(refused.at(-1)).toBe(429);
    // Blocked now, even for a request that would work, until the minute is over.
    expect((await request(server).get('/ok')).status).toBe(429);
  });

  it('404s count too, so walking ids is still limited', async () => {
    expect((await spend(601, '/404')).at(-1)).toBe(429);
  });

  it("the API's own errors (5xx) never count against the caller", async () => {
    expect((await spend(700, '/500')).every((s) => s === 500)).toBe(true);
    expect((await request(server).get('/ok')).status).toBe(200);
  });

  it("one account's failures from the shared address don't block the platform owner", async () => {
    expect((await spend(601, '/404', `Bearer ${owner('owner-1')}`)).at(-1)).toBe(429);
    expect((await request(server).get('/ok').set('authorization', `Bearer ${admin('919399385943')}`)).status).toBe(200);
    expect((await request(server).get('/ok').set('authorization', `Bearer ${owner('owner-2')}`)).status).toBe(200);
  });

  it('a made-up, wrongly signed, expired or refresh token is counted against the address', async () => {
    await spend(600, '/401');
    const forged = jwt.sign({ sub: 'x', typ: 'admin' }, 'not-the-secret');
    const expired = jwt.sign({ sub: 'x', typ: 'admin', exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    const refresh = jwt.sign({ sub: 'x', typ: 'refresh' }, SECRET);
    for (const auth of ['Bearer nonsense', `Bearer ${forged}`, `Bearer ${expired}`, `Bearer ${refresh}`]) {
      expect((await request(server).get('/ok').set('authorization', auth)).status).toBe(429);
    }
  });

  it('store pages (publicRead): views that work are never limited; 60 unknown stores a minute are', async () => {
    expect((await spend(300, '/public/ok')).every((s) => s === 200)).toBe(true);
    const unknown = await spend(61, '/public/404');
    expect(unknown.filter((s) => s === 404)).toHaveLength(60);
    expect(unknown.at(-1)).toBe(429);
  });
});
