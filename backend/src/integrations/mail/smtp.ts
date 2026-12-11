import dns from 'node:dns';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { isBlockedIp } from '../../lib/safe-fetch';
import { MailSendError, type ImapCredentials, type OutgoingMessage, type SendResult, type SmtpCredentials } from './types';

/**
 * SMTP sending and IMAP connection tests (docs/mailcrm.md §Mailboxes). MailCRM uses them for Zoho
 * Mail; nothing here is Zoho-specific. Port of Quickly's smtp_utils.py and `_send_via_smtp`.
 *
 * Pure apart from DNS and sockets: switches (private hosts, plain SMTP, timeouts) come in as
 * `SmtpPolicy`, so MailCRM passes its env and the tests pass what they need.
 *
 * The host check runs on the resolved addresses and the connection then goes to THAT address (TLS
 * still verifies the certificate against the hostname), so a DNS answer can't change between the
 * check and the connect. MailCRM's hosts come from env, so it turns the private-address check off.
 */

export interface SmtpPolicy {
  allowPrivateHosts: boolean;
  allowPlain: boolean;
  /** 0 = Quickly's defaults: 30 s for a send, 15 s for a connection test. */
  timeoutSeconds: number;
}

export const SEND_TIMEOUT_DEFAULT_S = 30;
export const TEST_TIMEOUT_DEFAULT_S = 15;
/** Three failed sends in a row: the mailbox is "failing" and `inbox.send_failing` fires. */
export const SMTP_FAILURE_NOTIFY_THRESHOLD = 3;

export class SmtpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmtpConfigError';
  }
}

/**
 * Raw connection errors name hosts, ports and server banners; stored as-is, `last_test_error` would
 * be a network-probing oracle. The category text is Quickly's, word for word.
 */
export function sanitizeConnectionError(msg: string | null | undefined): string {
  const m = (msg ?? '').trim();
  if (!m) return '';
  const low = m.toLowerCase();
  if (low.includes('authentication') || low.includes('credentials') || low.startsWith('535') || low.includes('eauth')) {
    return 'Authentication failed — check username/password';
  }
  // Relay policy before the generic "refused": "sender refused: 550" is not a refused connection.
  if (low.includes('sender refused') || low.includes('sender rejected')) {
    return 'Relay rejected the sender address (check MAIL FROM / relay policy)';
  }
  if (low.includes('recipient refused') || low.includes('recipient rejected')) return 'Relay rejected the recipient address';
  if (low.includes('timed out') || low.includes('timeout')) return 'Connection timed out';
  if (low.includes('refused')) return 'Connection refused';
  if (low.includes('certificate') || low.includes('ssl') || low.includes('tls')) return 'TLS/certificate error';
  if (low.includes('getaddrinfo') || low.includes('name or service not known') || low.includes('not known') || low.includes('no address') || low.includes('enotfound')) {
    return 'DNS resolution failed — check the hostname';
  }
  return 'Connection failed (details in server logs)';
}

export type MailboxHealth = 'ok' | 'failing' | 'unknown';

/** Quickly's derive_inbox_health: a paused mailbox with no error is still `ok` (paused shows apart). */
export function deriveHealth(h: {
  lastSendError?: string | null;
  lastTestOk?: boolean | null;
  lastTestAt?: Date | string | null;
}): MailboxHealth {
  if (h.lastSendError) return 'failing';
  if (h.lastTestOk && h.lastTestAt) return 'ok';
  if (h.lastTestAt) return 'failing';
  return 'unknown';
}

/** 465 → implicit TLS, 587 → STARTTLS; a contradicting pair is corrected to the port's mode. */
export function applyPortTlsInference(port: number, useStartTls: boolean, useSsl: boolean): { startTls: boolean; ssl: boolean } {
  if (port === 465) return { startTls: false, ssl: true };
  if (port === 587) return { startTls: true, ssl: false };
  return { startTls: useStartTls, ssl: useSsl };
}

export interface SmtpSettingsInput {
  smtpHost: string;
  smtpPort: number;
  smtpStartTls: boolean;
  smtpSsl: boolean;
  smtpUsername: string;
  smtpPassword: string;
  imapHost?: string;
  imapPort?: number;
  imapUsername?: string;
  imapPassword?: string;
}

/** Quickly's validate_smtp_account_payload, minus the host check (async, see assertHostAllowed). */
export function validateSmtpSettings(data: SmtpSettingsInput, policy: Pick<SmtpPolicy, 'allowPlain'>): string | null {
  if (!data.smtpHost.trim()) return 'smtp_host is required';
  if (data.smtpHost.length > 255) return 'smtp_host is too long';
  if (!(data.smtpPort >= 1 && data.smtpPort <= 65535)) return 'smtp_port must be between 1 and 65535';
  if (data.smtpStartTls && data.smtpSsl) return 'Use either STARTTLS or implicit SSL, not both';
  // Plain SMTP would send the password in clear. Escape hatch for local relay doubles only.
  if (!data.smtpStartTls && !data.smtpSsl && !policy.allowPlain) return 'SMTP connection must use STARTTLS or implicit SSL';
  if (!data.smtpUsername.trim()) return 'smtp_username is required';
  if (!data.smtpPassword) return 'smtp_password is required';
  if ((data.imapHost ?? '').trim()) {
    const p = data.imapPort ?? 993;
    if (!(p >= 1 && p <= 65535)) return 'imap_port must be between 1 and 65535';
    if (!(data.imapUsername ?? '').trim()) return 'imap_username is required when imap_host is set';
    if (!data.imapPassword) return 'imap_password is required when imap_host is set';
  }
  return null;
}

export type ResolveAll = (host: string) => Promise<Array<{ address: string; family: number }>>;
const defaultResolve: ResolveAll = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

/**
 * The address to connect to, after checking every address the host resolves to. A DNS failure is
 * not an error here: the connection then reports it in its own words. Returns null in that case
 * (connect by name).
 */
export async function assertHostAllowed(host: string, policy: Pick<SmtpPolicy, 'allowPrivateHosts'>, resolve: ResolveAll = defaultResolve): Promise<string | null> {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return null;
  let addresses: Array<{ address: string; family: number }>;
  if (net.isIP(h)) addresses = [{ address: h, family: net.isIP(h) }];
  else {
    try {
      addresses = await resolve(h);
    } catch {
      return null;
    }
  }
  if (!policy.allowPrivateHosts && (h === 'localhost' || addresses.some((a) => isBlockedIp(a.address)))) {
    throw new SmtpConfigError(
      `${h} points at a private/internal address and cannot be used for SMTP/IMAP.`,
    );
  }
  const v4 = addresses.find((a) => a.family === 4);
  return (v4 ?? addresses[0])?.address ?? null;
}

function seconds(policy: SmtpPolicy, fallback: number): number {
  return (policy.timeoutSeconds > 0 ? policy.timeoutSeconds : fallback) * 1000;
}

async function createTransport(creds: SmtpCredentials, policy: SmtpPolicy, timeoutMs: number, resolve?: ResolveAll) {
  const address = await assertHostAllowed(creds.host, policy, resolve);
  return nodemailer.createTransport({
    host: address ?? creds.host,
    port: creds.port,
    secure: creds.secure,
    requireTLS: creds.startTls && !creds.secure,
    ignoreTLS: !creds.startTls && !creds.secure,
    auth: { user: creds.username, pass: creds.password },
    // Certificate is verified against the NAME even though we connect to the checked address.
    tls: { servername: creds.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    name: 'mailcrm.local',
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

interface NodemailerError {
  code?: string;
  responseCode?: number;
  command?: string;
  response?: string;
  message?: string;
}

/** Quickly's SMTP mapping: who refused what decides the slot's fate. */
export function classifySmtpError(err: unknown): MailSendError {
  const e = (err ?? {}) as NodemailerError;
  const status = e.responseCode;
  const text = `${e.response ?? e.message ?? 'SMTP error'}`.slice(0, 300);
  const command = (e.command ?? '').toUpperCase();
  if (e.code === 'EAUTH' || command.startsWith('AUTH')) return new MailSendError('auth', `SMTP authentication failed: ${text}`, status);
  if (command.startsWith('MAIL FROM')) return new MailSendError('auth', `SMTP sender refused: ${text}`, status);
  if (command.startsWith('RCPT TO') || e.code === 'EENVELOPE') return new MailSendError('invalid_recipient', `SMTP recipient refused: ${text}`, status);
  if (command === 'DATA' || command === '.' || e.code === 'EMESSAGE') {
    if (status && status >= 500) return new MailSendError('bounce', `SMTP data refused (${status}): ${text}`, status);
    return new MailSendError('transient', `SMTP data deferred (${status ?? '?'}): ${text}`, status);
  }
  return new MailSendError('transient', `SMTP connection error: ${text}`, status);
}

export async function smtpSend(message: OutgoingMessage, creds: SmtpCredentials, policy: SmtpPolicy, resolve?: ResolveAll): Promise<SendResult & { response: string }> {
  let transport: nodemailer.Transporter;
  try {
    transport = await createTransport(creds, policy, seconds(policy, SEND_TIMEOUT_DEFAULT_S), resolve);
  } catch (err) {
    if (err instanceof SmtpConfigError) throw new MailSendError('auth', err.message);
    throw err;
  }
  try {
    const info = await transport.sendMail({ envelope: { from: message.from, to: [message.to] }, raw: message.raw });
    if (info.rejected?.length) throw new MailSendError('invalid_recipient', `SMTP recipient refused: ${String(info.response ?? '').slice(0, 300)}`);
    return { messageId: message.messageId, threadId: null, response: String(info.response ?? '') };
  } catch (err) {
    if (err instanceof MailSendError) throw err;
    throw classifySmtpError(err);
  } finally {
    transport.close();
  }
}

export interface ConnectionTestResult {
  ok: boolean;
  error: string;
  detail: string;
}

/** EHLO → STARTTLS/TLS → AUTH (nodemailer's verify), like Quickly's LOGIN + NOOP. */
export async function testSmtpConnection(creds: SmtpCredentials, policy: SmtpPolicy, resolve?: ResolveAll): Promise<ConnectionTestResult> {
  let transport: nodemailer.Transporter | null = null;
  try {
    transport = await createTransport(creds, policy, seconds(policy, TEST_TIMEOUT_DEFAULT_S), resolve);
    await transport.verify();
    return { ok: true, error: '', detail: 'SMTP login + NOOP succeeded' };
  } catch (err) {
    const e = err as NodemailerError;
    if (err instanceof SmtpConfigError) return { ok: false, error: err.message, detail: '' };
    const auth = e.code === 'EAUTH';
    return { ok: false, error: `SMTP ${auth ? 'authentication' : 'connection'} failed: ${e.response ?? e.message ?? 'error'}`, detail: '' };
  } finally {
    transport?.close();
  }
}

export function imapClient(creds: ImapCredentials, address: string | null, timeoutMs: number): ImapFlow {
  return new ImapFlow({
    host: address ?? creds.host,
    port: creds.port,
    secure: creds.ssl,
    auth: { user: creds.username, pass: creds.password },
    tls: { servername: creds.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs * 4,
    disableAutoIdle: true,
  });
}

/** Login + read-only INBOX select. Not configured = ok, skipped (send-only mailbox). */
export async function testImapConnection(creds: ImapCredentials | null, policy: SmtpPolicy, resolve?: ResolveAll): Promise<ConnectionTestResult> {
  if (!creds || !creds.host.trim()) return { ok: true, error: '', detail: 'IMAP not configured — skipped' };
  let client: ImapFlow | null = null;
  try {
    const address = await assertHostAllowed(creds.host, policy, resolve);
    client = imapClient(creds, address, seconds(policy, TEST_TIMEOUT_DEFAULT_S));
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    lock.release();
    return { ok: true, error: '', detail: 'IMAP login + INBOX select succeeded' };
  } catch (err) {
    if (err instanceof SmtpConfigError) return { ok: false, error: err.message, detail: '' };
    const e = err as { authenticationFailed?: boolean; message?: string; responseText?: string };
    return {
      ok: false,
      error: `IMAP ${e.authenticationFailed ? 'authentication' : 'connection'} failed: ${e.responseText ?? e.message ?? 'error'}`,
      detail: '',
    };
  } finally {
    await client?.logout().catch(() => undefined);
  }
}
