import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { safePost, type SafeFetchError } from '../../src/lib/safe-fetch';
import {
  askHook,
  buildHookPayload,
  cachedDecision,
  decisionRecord,
  decisionSummary,
  DEFAULT_HOLD_RETRY_MS,
  hookChecksStep,
  hookUrlAllowed,
  MAX_HOLD_RETRY_MS,
  parseHookResponse,
  signHookBody,
  type HookConfig,
} from '../../src/modules/mailcrm/pre-send-hook';

/**
 * MailCRM's pre-send hook (Quickly's pre_send_hook.py) and the guarded POST it goes through. Pure
 * functions plus a throwaway loopback server; no DB, no external network.
 */

// A local stand-in for the owner's hook. `next` decides how it answers the next request.
let server: http.Server;
let base = '';
let next: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void = (_q, _b, res) => res.end('{}');
const seen: { headers: http.IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      next(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});

const codeOf = async (p: Promise<unknown>) => p.then(() => null, (e: SafeFetchError) => e.code);

describe('safePost', () => {
  it('refuses private and loopback targets unless loopback is allowed', async () => {
    expect(await codeOf(safePost('http://10.0.0.1:9/hook', '{}'))).toBe('BLOCKED');
    expect(await codeOf(safePost(`${base}/hook`, '{}'))).toBe('BLOCKED');
    expect(await codeOf(safePost('http://localhost:9/hook', '{}'))).toBe('BLOCKED');
    expect(await codeOf(safePost('file:///etc/passwd', '{}'))).toBe('BAD_URL');
  });

  it('checks the address a name resolves to, even with loopback allowed', async () => {
    const resolve = async () => [{ address: '10.1.2.3', family: 4 }];
    expect(await codeOf(safePost('https://hooks.example.test/x', '{}', { resolve, allowLoopback: true }))).toBe('BLOCKED');
  });

  it('posts the body and headers to a local hook when loopback is allowed', async () => {
    next = (_q, _b, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    const r = await safePost(`${base}/hook`, '{"a":1}', { allowLoopback: true, headers: { 'content-type': 'application/json', 'x-test': 'yes' } });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('{"ok":true}');
    const last = seen.at(-1)!;
    expect(last.body).toBe('{"a":1}');
    expect(last.headers['x-test']).toBe('yes');
    expect(last.headers['content-length']).toBe('7');
  });

  it('does not follow redirects', async () => {
    next = (_q, _b, res) => res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    const r = await safePost(`${base}/hook`, '{}', { allowLoopback: true });
    expect(r.status).toBe(302);
  });

  it('gives up on a slow answer and on an oversized one', async () => {
    next = () => undefined; // never answers
    expect(await codeOf(safePost(`${base}/hook`, '{}', { allowLoopback: true, timeoutMs: 200 }))).toBe('TIMEOUT');
    next = (_q, _b, res) => res.end('x'.repeat(5000));
    expect(await codeOf(safePost(`${base}/hook`, '{}', { allowLoopback: true, maxBytes: 1000 }))).toBe('TOO_LARGE');
  });
});

describe('pre-send hook: configuration rules', () => {
  it('allows https, and plain http only to this machine', () => {
    for (const ok of ['https://hooks.example.com/x', 'http://localhost:3000/hook', 'http://127.0.0.1/hook', 'http://[::1]:8080/']) {
      expect(hookUrlAllowed(ok)).toBe(true);
    }
    for (const bad of ['http://hooks.example.com/x', 'ftp://x.com', 'not a url', '']) expect(hookUrlAllowed(bad)).toBe(false);
  });

  it('checks the first email only, or every email', () => {
    expect(hookChecksStep({ scope: 'first' }, 0)).toBe(true);
    expect(hookChecksStep({ scope: 'first' }, 1)).toBe(false);
    expect(hookChecksStep({ scope: 'all' }, 3)).toBe(true);
  });

  it("summarises a decision like Quickly's HookDecision.summary()", () => {
    const d = { decision: 'deny' as const, reason: '', reference: '', error: '' };
    expect(decisionSummary(d)).toBe('deny');
    expect(decisionSummary({ ...d, reason: 'Existing customer' })).toBe('deny: Existing customer');
    expect(decisionSummary({ ...d, reason: 'Existing customer', reference: 'CRM-7' })).toBe('deny: Existing customer (ref CRM-7)');
    expect(decisionSummary({ ...d, decision: 'error', error: 'HTTP 500' } as never)).toBe('error: HTTP 500');
  });
});

describe('pre-send hook: the request', () => {
  const lead = { id: 'lead-1', email: 'a@b.co', name: '  Ann   Lee ', custom_data: { company: 'Acme', ['k'.repeat(80)]: 'v'.repeat(600), n: 5 } };
  const campaign = { id: 'camp-1', name: 'Q1 outreach' };
  const at = new Date('2026-12-10T10:00:00.000Z');

  it('sends only id and email by default, and contact details when asked', () => {
    const minimal = buildHookPayload(lead, campaign, 'minimal', at);
    expect(minimal).toEqual({
      event: 'pre_send',
      version: 1,
      timestamp: '2026-12-10T10:00:00.000Z',
      lead: { id: 'lead-1', email: 'a@b.co' },
      campaign: { id: 'camp-1', name: 'Q1 outreach' },
    });
    const contact = buildHookPayload(lead, campaign, 'contact', at).lead as Record<string, any>;
    expect(contact.name).toBe('Ann Lee');
    expect(contact.company).toBe('Acme');
    expect(contact.custom_data.n).toBe('5');
    expect(contact.custom_data['k'.repeat(64)]).toHaveLength(500);
  });

  it('signs "timestamp.body" with HMAC-SHA256', () => {
    const sig = signHookBody('s3cret', '1700000000', '{"a":1}');
    expect(sig).toBe(`v1=${createHmac('sha256', 's3cret').update('1700000000.{"a":1}').digest('hex')}`);
  });

  it('reads the answer, with Quickly’s error texts', () => {
    expect(parseHookResponse(500, '').error).toBe('HTTP 500');
    expect(parseHookResponse(200, 'nope').error).toBe('response was not JSON');
    expect(parseHookResponse(200, '[1]').error).toBe('response was not a JSON object');
    expect(parseHookResponse(200, '{"decision":"maybe"}').error).toBe("unknown decision 'maybe'");
    const allow = parseHookResponse(200, '{"decision":" ALLOW ","reason":"  fine \\n  here ","reference":"R-1"}');
    expect(allow).toMatchObject({ decision: 'allow', reason: 'fine here', reference: 'R-1', retryAfterMs: null });
    expect(parseHookResponse(200, '{"decision":"hold","retry_after_seconds":60}').retryAfterMs).toBe(60_000);
    expect(parseHookResponse(200, '{"decision":"hold","retry_after_seconds":99999999}').retryAfterMs).toBe(MAX_HOLD_RETRY_MS);
    expect(parseHookResponse(200, '{"decision":"hold","retry_after_seconds":-5}').retryAfterMs).toBeNull();
    expect(parseHookResponse(200, `{"decision":"deny","reason":"${'r'.repeat(400)}"}`).reason).toHaveLength(300);
  });

  it('posts a signed request to the hook and returns its decision', async () => {
    next = (_q, _b, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"decision":"deny","reason":"Customer"}');
    const config: HookConfig = { url: `http://127.0.0.1:${new URL(base).port}/hook`, secret: 'shh', onError: 'allow', scope: 'first', fields: 'minimal' };
    const d = await askHook(config, buildHookPayload(lead, campaign, 'minimal', at), at);
    expect(d).toMatchObject({ decision: 'deny', reason: 'Customer', cached: false });
    const { headers, body } = seen.at(-1)!;
    expect(headers['x-mailcrm-event']).toBe('pre_send');
    expect(headers['user-agent']).toBe('MailCRM-PreSendHook/1');
    expect(headers['x-mailcrm-timestamp']).toBe(String(at.getTime() / 1000));
    expect(headers['x-mailcrm-signature']).toBe(signHookBody('shh', String(at.getTime() / 1000), body));
    expect(JSON.parse(body).lead).toEqual({ id: 'lead-1', email: 'a@b.co' });
  });

  it('turns an error status and a silent hook into the decision "error"', async () => {
    const config: HookConfig = { url: `${base}/hook`, secret: '', onError: 'hold', scope: 'first', fields: 'minimal' };
    next = (_q, _b, res) => res.writeHead(503).end();
    expect(await askHook(config, buildHookPayload(lead, campaign, 'minimal', at))).toMatchObject({ decision: 'error', error: 'HTTP 503' });
    expect(seen.at(-1)!.headers['x-mailcrm-signature']).toBeUndefined();
    next = () => undefined;
    expect(await askHook(config, buildHookPayload(lead, campaign, 'minimal', at))).toMatchObject({ decision: 'error', error: 'no answer within 3s' });
  }, 10_000);
});

describe('pre-send hook: the answer kept on the lead', () => {
  const config = { url: 'https://hooks.example.com/check', onError: 'hold' as const };
  const now = new Date('2026-12-10T10:00:00.000Z');
  const day = 86_400_000;

  it('records hold with its retry time, and an error with the policy applied', () => {
    const hold = decisionRecord(config, parseHookResponse(200, '{"decision":"hold"}'), now);
    expect(hold.decision).toBe('hold');
    expect(hold.check).toMatchObject({ decision: 'hold', host: 'hooks.example.com', checkedAt: now.toISOString() });
    expect(Date.parse(hold.check.retryAt!) - now.getTime()).toBe(DEFAULT_HOLD_RETRY_MS);
    const err = decisionRecord(config, parseHookResponse(500, ''), now);
    expect(err.decision).toBe('error_hold');
    expect(err.check).toMatchObject({ decision: 'error', error: 'HTTP 500', retryAt: null });
  });

  it('reuses allow and deny for 30 days and hold until its retry time, from the same host only', () => {
    const allow = decisionRecord(config, parseHookResponse(200, '{"decision":"allow","reference":"R"}'), now).check;
    expect(cachedDecision(allow, config, new Date(now.getTime() + 29 * day))).toMatchObject({ decision: 'allow', reference: 'R', cached: true });
    expect(cachedDecision(allow, config, new Date(now.getTime() + 31 * day))).toBeNull();
    expect(cachedDecision(allow, { url: 'https://other.example.com/check' }, now)).toBeNull();

    const hold = decisionRecord(config, parseHookResponse(200, '{"decision":"hold","retry_after_seconds":3600}'), now).check;
    expect(cachedDecision(hold, config, new Date(now.getTime() + 30 * 60_000))?.decision).toBe('hold');
    expect(cachedDecision(hold, config, new Date(now.getTime() + 2 * 3_600_000))).toBeNull();

    const err = decisionRecord(config, parseHookResponse(500, ''), now).check;
    expect(cachedDecision(err, config, now)).toBeNull();
    expect(cachedDecision(null, config, now)).toBeNull();
    expect(cachedDecision({ decision: 'allow', host: 'hooks.example.com' }, config, now)).toBeNull();
  });
});
