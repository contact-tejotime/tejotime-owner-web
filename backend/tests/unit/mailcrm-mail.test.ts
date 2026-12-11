import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inferSmtpTls, parseEnvMailboxes } from '../../src/lib/mailcrm-mailbox-config';
import { effectiveDailyLimit, rampComplete, rampDay } from '../../src/modules/mailcrm/ramp';
import {
  applyPortTlsInference,
  assertHostAllowed,
  classifySmtpError,
  deriveHealth,
  sanitizeConnectionError,
  smtpSend,
  testSmtpConnection,
  validateSmtpSettings,
} from '../../src/integrations/mail/smtp';
import { composeMessage, normaliseMessageId } from '../../src/integrations/mail/mime';
import { diagnose, isCloudflareIp, redact, renderTextReport } from '../../src/integrations/mail/diagnose';
import { backoffSeconds, errorText } from '../../src/modules/mailcrm/jobs';
import { addDays, clockInZone, weekdayOf, zonedTimeToUtc } from '../../src/modules/mailcrm/time';

/**
 * MailCRM's mail layer (docs/mailcrm.md), the parts that need no database: Zoho mailbox parsing,
 * warm-up, SMTP rules and error mapping, MIME, Diagnose, job backoff and the timezone helpers.
 * Diagnose and the SMTP send run against a fake SMTP server on 127.0.0.1 (no network).
 */

describe('MAILCRM_MAILBOXES (Zoho)', () => {
  it('blank is no mailboxes; bad JSON or a bad entry is an error naming the path, never the value', () => {
    expect(parseEnvMailboxes('')).toEqual({ ok: true, mailboxes: [] });
    expect(parseEnvMailboxes('{')).toEqual({ ok: false, error: 'MAILCRM_MAILBOXES is not valid JSON' });
    const r = parseEnvMailboxes(JSON.stringify([{ email: 'a@x.com', password: 'p4ssw0rd!', extra: 1 }]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).not.toContain('p4ssw0rd');
  });

  it('an entry is the address, a password and an optional name; the address is lower-cased', () => {
    const r = parseEnvMailboxes(JSON.stringify([{ email: 'Support@TejoTime.com', name: 'TejoTime', password: 'app-pw' }, { email: 'b@x.com', password: 'pw' }]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mailboxes[0]).toEqual({ email: 'support@tejotime.com', name: 'TejoTime', password: 'app-pw' });
    expect(r.mailboxes[1]).toEqual({ email: 'b@x.com', password: 'pw' });
  });

  it('rejects duplicates, a missing password and the old per-provider fields', () => {
    expect(parseEnvMailboxes(JSON.stringify([{ email: 'a@x.com', password: 'p' }, { email: 'A@x.com', password: 'q' }])).ok).toBe(false);
    expect(parseEnvMailboxes(JSON.stringify([{ email: 'a@x.com' }])).ok).toBe(false);
    expect(parseEnvMailboxes(JSON.stringify([{ email: 'a@x.com', password: 'p', provider: 'gmail' }])).ok).toBe(false);
    expect(parseEnvMailboxes(JSON.stringify([{ email: 'a@x.com', password: 'p', smtpHost: 'smtp.x.com' }])).ok).toBe(false);
  });

  it('infers TLS from the port: 465 SSL, anything else STARTTLS', () => {
    expect(inferSmtpTls(465)).toEqual({ secure: true, startTls: false });
    expect(inferSmtpTls(587)).toEqual({ secure: false, startTls: true });
    expect(inferSmtpTls(2525)).toEqual({ secure: false, startTls: true });
    // Plain only for a test port, never for Zoho's two.
    expect(inferSmtpTls(2525, true)).toEqual({ secure: false, startTls: false });
    expect(inferSmtpTls(465, true)).toEqual({ secure: true, startTls: false });
    expect(inferSmtpTls(587, true)).toEqual({ secure: false, startTls: true });
  });
});

describe('warm-up (ramp-up)', () => {
  const base = {
    maxPerDay: 50,
    rampUpEnabled: true,
    rampUpStart: 5,
    rampUpStep: 3,
    rampUpStartedAt: new Date('2026-03-01T10:00:00Z'),
    rampUpPausedAt: null,
    paused: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };

  it('is the max when off', () => {
    expect(effectiveDailyLimit({ ...base, rampUpEnabled: false })).toBe(50);
    expect(rampDay({ ...base, rampUpEnabled: false })).toBeNull();
  });

  it('starts at start and adds step per calendar day, capped at the max', () => {
    expect(effectiveDailyLimit(base, new Date('2026-03-01T23:00:00Z'))).toBe(5);
    expect(effectiveDailyLimit(base, new Date('2026-03-02T00:30:00Z'))).toBe(8);
    expect(effectiveDailyLimit(base, new Date('2026-03-11T00:00:00Z'))).toBe(35);
    expect(effectiveDailyLimit(base, new Date('2026-04-30T00:00:00Z'))).toBe(50);
    expect(rampComplete(base, new Date('2026-04-30T00:00:00Z'))).toBe(true);
    expect(rampDay(base, new Date('2026-03-03T00:00:00Z'))).toBe(3);
  });

  it('freezes at the pause day while paused', () => {
    const paused = { ...base, paused: true, rampUpPausedAt: new Date('2026-03-03T08:00:00Z') };
    expect(effectiveDailyLimit(paused, new Date('2026-03-20T00:00:00Z'))).toBe(11);
  });

  it('a zero step or start still moves (Quickly floors both at 1)', () => {
    expect(effectiveDailyLimit({ ...base, rampUpStart: 0, rampUpStep: 0 }, new Date('2026-03-03T00:00:00Z'))).toBe(3);
  });
});

describe('SMTP rules', () => {
  it('sanitizes raw errors into Quickly categories', () => {
    expect(sanitizeConnectionError('535 5.7.8 Authentication credentials invalid')).toBe('Authentication failed — check username/password');
    expect(sanitizeConnectionError('sender refused: 550 not allowed')).toBe('Relay rejected the sender address (check MAIL FROM / relay policy)');
    expect(sanitizeConnectionError('recipient refused')).toBe('Relay rejected the recipient address');
    expect(sanitizeConnectionError('connect ETIMEDOUT 10.0.0.5:587 timed out')).toBe('Connection timed out');
    expect(sanitizeConnectionError('connect ECONNREFUSED 10.1.2.3:25')).toBe('Connection refused');
    expect(sanitizeConnectionError('self signed certificate in chain')).toBe('TLS/certificate error');
    expect(sanitizeConnectionError('getaddrinfo ENOTFOUND smtp.nope')).toBe('DNS resolution failed — check the hostname');
    expect(sanitizeConnectionError('weird')).toBe('Connection failed (details in server logs)');
    expect(sanitizeConnectionError('')).toBe('');
  });

  it('derives health like Quickly', () => {
    expect(deriveHealth({ lastSendError: 'x' })).toBe('failing');
    expect(deriveHealth({ lastTestOk: true, lastTestAt: new Date() })).toBe('ok');
    expect(deriveHealth({ lastTestOk: false, lastTestAt: new Date() })).toBe('failing');
    expect(deriveHealth({})).toBe('unknown');
  });

  it('corrects a TLS mode that contradicts 465/587 and keeps other ports', () => {
    expect(applyPortTlsInference(465, true, false)).toEqual({ startTls: false, ssl: true });
    expect(applyPortTlsInference(587, false, true)).toEqual({ startTls: true, ssl: false });
    expect(applyPortTlsInference(2525, false, true)).toEqual({ startTls: false, ssl: true });
  });

  it('validates settings: TLS required unless allowed, IMAP auth complete', () => {
    const ok = { smtpHost: 'h', smtpPort: 587, smtpStartTls: true, smtpSsl: false, smtpUsername: 'u', smtpPassword: 'p' };
    expect(validateSmtpSettings(ok, { allowPlain: false })).toBeNull();
    expect(validateSmtpSettings({ ...ok, smtpStartTls: false }, { allowPlain: false })).toBe('SMTP connection must use STARTTLS or implicit SSL');
    expect(validateSmtpSettings({ ...ok, smtpStartTls: false }, { allowPlain: true })).toBeNull();
    expect(validateSmtpSettings({ ...ok, smtpSsl: true }, { allowPlain: false })).toBe('Use either STARTTLS or implicit SSL, not both');
    expect(validateSmtpSettings({ ...ok, imapHost: 'i' }, { allowPlain: false })).toBe('imap_username is required when imap_host is set');
  });

  it('refuses private hosts unless allowed, but leaves DNS failures to the connection', async () => {
    await expect(assertHostAllowed('127.0.0.1', { allowPrivateHosts: false })).rejects.toThrow(/private\/internal/);
    await expect(assertHostAllowed('localhost', { allowPrivateHosts: false })).rejects.toThrow(/private\/internal/);
    await expect(assertHostAllowed('relay.test', { allowPrivateHosts: false }, async () => [{ address: '10.0.0.8', family: 4 }])).rejects.toThrow();
    expect(await assertHostAllowed('relay.test', { allowPrivateHosts: false }, async () => [{ address: '93.184.216.34', family: 4 }])).toBe('93.184.216.34');
    expect(await assertHostAllowed('127.0.0.1', { allowPrivateHosts: true })).toBe('127.0.0.1');
    expect(await assertHostAllowed('nx.test', { allowPrivateHosts: false }, async () => { throw new Error('ENOTFOUND'); })).toBeNull();
  });

  it('maps who refused what to the slot outcome', () => {
    expect(classifySmtpError({ code: 'EAUTH', responseCode: 535 }).kind).toBe('auth');
    expect(classifySmtpError({ code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550 }).kind).toBe('auth');
    expect(classifySmtpError({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }).kind).toBe('invalid_recipient');
    expect(classifySmtpError({ code: 'EMESSAGE', command: 'DATA', responseCode: 554 }).kind).toBe('bounce');
    expect(classifySmtpError({ code: 'EMESSAGE', command: 'DATA', responseCode: 451 }).kind).toBe('transient');
    expect(classifySmtpError({ code: 'ECONNECTION' }).kind).toBe('transient');
  });
});

describe('MIME', () => {
  it('normalises message ids', () => {
    expect(normaliseMessageId(' abc@x ')).toBe('<abc@x>');
    expect(normaliseMessageId('<a@x> <b@x>')).toBe('<a@x>');
    expect(normaliseMessageId('')).toBe('');
  });

  it('builds text + html with reply and unsubscribe headers', async () => {
    const m = await composeMessage({
      from: 'me@acme.com',
      fromName: 'Me',
      to: 'lead@x.com',
      subject: 'Re: Hello',
      text: 'Hi there',
      html: '<p>Hi there</p>',
      inReplyTo: 'first@acme.com',
      references: ['first@acme.com', '<second@acme.com>'],
      listUnsubscribeUrl: 'https://t.example.com/u/tok',
      oneClickUnsubscribe: true,
    });
    const raw = m.raw.toString();
    expect(m.messageId).toMatch(/^<\d+\.\d+\.[0-9a-f]+@acme\.com>$/);
    expect(raw).toContain(`Message-ID: ${m.messageId}`);
    expect(raw).toContain('In-Reply-To: <first@acme.com>');
    expect(raw).toContain('References: <first@acme.com> <second@acme.com>');
    expect(raw).toContain('List-Unsubscribe: <https://t.example.com/u/tok>');
    expect(raw).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(raw).toContain('multipart/alternative');
    expect(raw).toContain('From: Me <me@acme.com>');
  });

  it('no one-click header without an unsubscribe URL', async () => {
    const m = await composeMessage({ from: 'a@b.com', to: 'c@d.com', subject: 's', text: 't', oneClickUnsubscribe: true });
    expect(m.raw.toString()).not.toContain('List-Unsubscribe');
  });
});

describe('jobs and time helpers', () => {
  it('backs off 30·2^min(n−1, 8) seconds', () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(60);
    expect(backoffSeconds(5)).toBe(480);
    expect(backoffSeconds(20)).toBe(30 * 256);
  });

  it('keeps errors as "Class: message", capped', () => {
    expect(errorText(new TypeError('bad'))).toBe('TypeError: bad');
    expect(errorText(new Error('x'.repeat(5000))).length).toBe(4000);
  });

  it('converts wall-clock times in a zone to UTC, across DST', () => {
    expect(zonedTimeToUtc('2026-07-01', 9 * 60, 'America/New_York').toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(zonedTimeToUtc('2026-01-15', 9 * 60, 'America/New_York').toISOString()).toBe('2026-01-15T14:00:00.000Z');
    expect(zonedTimeToUtc('2026-03-02', 9 * 60 + 30, 'Asia/Kolkata').toISOString()).toBe('2026-03-02T04:00:00.000Z');
    expect(clockInZone(new Date('2026-03-02T04:00:00Z'), 'Asia/Kolkata')).toEqual({ date: '2026-03-02', minutes: 570, weekday: 0 });
  });

  it('weekday 0 is Monday; addDays crosses months', () => {
    expect(weekdayOf('2026-03-02')).toBe(0);
    expect(weekdayOf('2026-03-08')).toBe(6);
    expect(addDays('2026-02-27', 3)).toBe('2026-03-02');
  });
});

/** A tiny SMTP server: AUTH PLAIN with user/pass, refuses MAIL FROM from blocked@, RCPT to nobody@. */
function fakeSmtp() {
  const received: string[] = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let data = '';
    sock.write('220 fake.test ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(data);
            data = '';
            sock.write('250 2.0.0 queued as FAKE1\r\n');
          } else data += `${line}\n`;
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO')) sock.write('250-fake.test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000000\r\n');
        else if (up.startsWith('AUTH PLAIN')) {
          const decoded = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString();
          sock.write(decoded === '\0user@fake.test\0secret' ? '235 2.7.0 ok\r\n' : '535 5.7.8 Authentication credentials invalid\r\n');
        } else if (up.startsWith('MAIL FROM')) sock.write(up.includes('BLOCKED@') ? '550 5.7.1 sender not allowed\r\n' : '250 ok\r\n');
        else if (up.startsWith('RCPT TO')) sock.write(up.includes('NOBODY@') ? '550 5.1.1 no such user\r\n' : '250 ok\r\n');
        else if (up === 'DATA') {
          inData = true;
          sock.write('354 go ahead\r\n');
        } else if (up === 'RSET' || up === 'NOOP') sock.write('250 ok\r\n');
        else if (up === 'QUIT') {
          sock.write('221 bye\r\n');
          sock.end();
        } else sock.write('502 unknown\r\n');
      }
    });
    sock.on('error', () => undefined);
  });
  return { server, received };
}

describe('against a fake SMTP server', () => {
  const fake = fakeSmtp();
  let port = 0;
  const resolve = async () => [{ address: '127.0.0.1', family: 4 }];
  const policy = { allowPrivateHosts: true, allowPlain: true, timeoutSeconds: 5 };
  const creds = (over: Partial<{ username: string; password: string }> = {}) => ({
    host: '127.0.0.1',
    port,
    secure: false,
    startTls: false,
    username: 'user@fake.test',
    password: 'secret',
    ...over,
  });

  beforeAll(async () => {
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', () => r()));
    port = (fake.server.address() as net.AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => fake.server.close(() => r())));

  it('Diagnose passes every stage and sends a real probe, with credentials redacted', async () => {
    const report = await diagnose({
      host: 'relay.fake.test',
      port,
      useStartTls: false,
      username: 'user@fake.test',
      password: 'secret',
      toEmail: 'user@fake.test',
      resolve,
      blockPrivate: false,
      stageTimeoutS: 3,
    });
    expect(report.ok).toBe(true);
    expect(report.stages.map((s) => [s.name, s.ok])).toEqual([
      ['dns', true], ['tcp', true], ['tls', true], ['ehlo', true], ['auth', true],
      ['mail_from', true], ['rcpt_to', true], ['data', true], ['imap', true],
    ]);
    const all = JSON.stringify(report);
    expect(all).not.toContain('secret');
    expect(all).not.toContain(Buffer.from('\0user@fake.test\0secret').toString('base64'));
    expect(fake.received.at(-1)).toContain('X-MailCRM-Diagnose: 1');
    expect(renderTextReport(report)).toContain('Result: PASS');
  });

  it('Diagnose stops at AUTH with a hint, and labels the stages it never ran', async () => {
    const report = await diagnose({ host: 'relay.fake.test', port, useStartTls: false, username: 'user@fake.test', password: 'wrong', resolve, blockPrivate: false, stageTimeoutS: 3 });
    expect(report.ok).toBe(false);
    const auth = report.stages.find((s) => s.name === 'auth')!;
    expect(auth.detail).toMatch(/^Authentication failed \(535\)/);
    expect(report.stages.find((s) => s.name === 'data')!.detail).toBe('Skipped — auth failed first.');
    expect(report.verdict).toMatch(/credentials are rejected/);
  });

  it('Diagnose separates relay policy at MAIL FROM from auth', async () => {
    const report = await diagnose({ host: 'relay.fake.test', port, useStartTls: false, username: 'user@fake.test', password: 'secret', fromEmail: 'blocked@fake.test', resolve, blockPrivate: false, stageTimeoutS: 3 });
    expect(report.stages.find((s) => s.name === 'auth')!.ok).toBe(true);
    expect(report.stages.find((s) => s.name === 'mail_from')!.ok).toBe(false);
    expect(report.hints.join(' ')).toMatch(/relay policy/);
  });

  it('Diagnose refuses a private address when private hosts are blocked', async () => {
    const report = await diagnose({ host: 'relay.fake.test', port, useStartTls: false, resolve, stageTimeoutS: 3 });
    expect(report.ok).toBe(false);
    expect(report.stages[0]!.detail).toMatch(/private\/internal/);
  });

  it('flags Cloudflare-proxied hosts and redacts AUTH lines', () => {
    expect(isCloudflareIp('104.16.1.1')).toBe(true);
    expect(isCloudflareIp('8.8.8.8')).toBe(false);
    expect(redact('AUTH PLAIN AHVzZXIAc2VjcmV0')).toBe('AUTH PLAIN ***redacted***');
  });

  it('sends through nodemailer and maps a refused recipient and bad auth', async () => {
    const msg = await composeMessage({ from: 'user@fake.test', to: 'lead@x.test', subject: 'Hi', text: 'Hello' });
    const out = await smtpSend({ from: 'user@fake.test', fromName: '', to: 'lead@x.test', subject: 'Hi', raw: msg.raw, messageId: msg.messageId }, creds(), policy, resolve);
    expect(out.messageId).toBe(msg.messageId);
    expect(fake.received.at(-1)).toContain('Subject: Hi');

    await expect(
      smtpSend({ from: 'user@fake.test', fromName: '', to: 'nobody@x.test', subject: 'Hi', raw: msg.raw, messageId: msg.messageId }, creds(), policy, resolve),
    ).rejects.toMatchObject({ kind: 'invalid_recipient' });
    await expect(
      smtpSend({ from: 'user@fake.test', fromName: '', to: 'lead@x.test', subject: 'Hi', raw: msg.raw, messageId: msg.messageId }, creds({ password: 'nope' }), policy, resolve),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  it('the connection test reports auth failures without throwing', async () => {
    expect((await testSmtpConnection(creds(), policy, resolve)).ok).toBe(true);
    const bad = await testSmtpConnection(creds({ password: 'nope' }), policy, resolve);
    expect(bad.ok).toBe(false);
    expect(sanitizeConnectionError(bad.error)).toBe('Authentication failed — check username/password');
  });
});
