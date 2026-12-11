import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Where MailCRM's tracking links point (docs/mailcrm.md §5E.3): always the API's own public address.
 * The owner removed Quickly's Beacon relay and per-mailbox tracking hostname (DNS setup) on
 * 2026-12-11. This file proves, with no database and no network:
 *   - every link and the preview's unsubscribe link use MAILCRM_PUBLIC_BASE_URL (else APP_BASE_URL);
 *   - the public routes those options opened (the relay's event intake, tls-ask, the tracking probe)
 *     are gone, while the pixel, the click redirect and the unsubscribe page still answer;
 *   - the open pixel may be shown inside another site's page.
 * scripts/smoke-mailcrm-tracking.mjs proves the same end to end, through a real send.
 */

vi.hoisted(() => {
  // Before any import reads config/env (dotenv never overrides what is already set).
  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    ENCRYPTION_DATA_KEY: '',
    APP_BASE_URL: 'https://api.example.test',
    MAILCRM_PUBLIC_BASE_URL: 'https://mail.example.test/',
    MAILCRM_MODE: 'production',
  });
});

vi.mock('../../src/db/pool', () => ({
  one: vi.fn(async () => null),
  many: vi.fn(async () => []),
  exec: vi.fn(async () => 1),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn(), totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

const events = vi.hoisted(() => ({
  recordOpen: vi.fn(async () => true),
  recordClick: vi.fn(async () => 'https://brand.example/x'),
  unsubscribe: vi.fn(async () => 'unsubscribed'),
}));
vi.mock('../../src/modules/mailcrm/tracking-events', () => events);

import { PUBLIC_PREFIX, previewUnsubscribeUrl, publicBaseUrl, trackingBase } from '../../src/modules/mailcrm/config';

const APP = 'https://mail.example.test';

beforeEach(() => {
  vi.clearAllMocks();
});

async function publicApp() {
  await import('../../src/modules/mailcrm/tracking.routes');
  const { mailcrmPublicRouter } = await import('../../src/modules/mailcrm/public.routes');
  const app = express();
  app.use(express.json());
  app.use(PUBLIC_PREFIX, mailcrmPublicRouter);
  return app;
}

describe('where every link points', () => {
  it('the API\'s public address, without its trailing slash', () => {
    expect(publicBaseUrl()).toBe(APP);
    expect(trackingBase()).toBe(`${APP}${PUBLIC_PREFIX}`);
  });

  it("a preview's unsubscribe link is the placeholder page there", () => {
    expect(previewUnsubscribeUrl()).toBe(`${APP}${PUBLIC_PREFIX}/u/preview`);
  });
});

describe('the public tracking routes', () => {
  it('the pixel, a tracked link and the unsubscribe page still answer', async () => {
    const app = await publicApp();
    expect((await request(app).get(`${PUBLIC_PREFIX}/o/abc`)).status).toBe(200);
    const click = await request(app).get(`${PUBLIC_PREFIX}/c/abc`);
    expect(click.status).toBe(302);
    expect(click.headers.location).toBe('https://brand.example/x');
    expect(events.recordOpen).toHaveBeenCalledTimes(1);
    expect(events.recordClick).toHaveBeenCalledTimes(1);
  });

  it("have no Beacon relay intake, tls-ask or tracking probe any more", async () => {
    const app = await publicApp();
    expect((await request(app).post(`${PUBLIC_PREFIX}/api/beacon/ingest`).send({ kind: 'open', token: 'abc' })).status).toBe(404);
    expect((await request(app).get(`${PUBLIC_PREFIX}/tls-ask?domain=track.brand.example`)).status).toBe(404);
    expect((await request(app).get(`${PUBLIC_PREFIX}/tracking-probe`)).status).toBe(404);
    expect(events.recordOpen).not.toHaveBeenCalled();
  });
});

// ---- The open pixel inside another site's page ----

describe('the open pixel', () => {
  // Mounted as app.ts mounts it: behind helmet(), whose default Cross-Origin-Resource-Policy is
  // same-origin. A webmail page that loads the pixel straight from this API (not through a proxy
  // like Gmail's) is another site, and the browser refuses a same-origin resource there: the open
  // was counted, but the lead's mail app showed a broken image.
  it('may be shown by a page on another site, and stays an uncached GIF', async () => {
    const { default: helmet } = await import('helmet');
    await import('../../src/modules/mailcrm/tracking.routes');
    const { mailcrmPublicRouter } = await import('../../src/modules/mailcrm/public.routes');
    const app = express();
    app.use(helmet());
    app.use(PUBLIC_PREFIX, mailcrmPublicRouter);

    const res = await request(app).get(`${PUBLIC_PREFIX}/o/abc`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^image\/gif/);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});
