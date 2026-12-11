import { exec, many, one } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { diagnose, type DiagnosticReport } from '../../integrations/mail/diagnose';
import { deriveHealth, sanitizeConnectionError, testImapConnection, testSmtpConnection } from '../../integrations/mail/smtp';
import { isMailSendError } from '../../integrations/mail/types';
import { envMailboxFor, mailServers, smtpPolicy } from './config';
import { clearAuthCooldown, imapCredentials, smtpCredentials } from './credentials';
import { mailboxRow } from './mailboxes.service';
import { sendFromMailbox } from './transport';

/**
 * A mailbox's Zoho connection: its settings (read-only — they live in env), Test, Diagnose and Send
 * test (docs/mailcrm.md §Tests, Diagnose and test sends): Quickly's /api/smtp router without the
 * parts that saved credentials, since MailCRM keeps none.
 *
 * Diagnose and Send test open real connections to Zoho, so each has a 20 s cooldown per mailbox.
 */

const COOLDOWN_MS = 20_000;
const DIAGNOSE_HARD_TIMEOUT_MS = 45_000;
export const SEND_TEST_TIMEOUT_MS = 60_000;
const lastDiagnose = new Map<string, number>();
const lastSendTest = new Map<string, number>();

function cooldown(store: Map<string, number>, key: string, what: string): void {
  const last = store.get(key);
  const remaining = last ? COOLDOWN_MS - (Date.now() - last) : 0;
  if (remaining > 0) {
    const retryAfter = Math.ceil(remaining / 1000);
    throw new AppError(429, 'COOLDOWN', `Please wait ${retryAfter}s before ${what} again.`, [
      { field: 'retryAfter', rule: 'cooldown', message: String(retryAfter) },
    ]);
  }
  // Stamped BEFORE the work: two requests at once must not both pass, and a timeout must count.
  store.set(key, Date.now());
}

export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => (t = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(t));
}

/** The servers and login a mailbox uses. No password: it stays in env. */
export interface SmtpAccountDto {
  mailboxId: string;
  /** The address is in MAILCRM_MAILBOXES, so there is a password to log in with. */
  inEnv: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpStartTls: boolean;
  smtpSsl: boolean;
  smtpUsername: string;
  /** Blank = MAILCRM_IMAP_HOST is blank: send only. */
  imapHost: string;
  imapPort: number;
  imapUsername: string;
  imapSsl: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string;
  lastSendError: string;
  lastSendAt: string | null;
  lastDiagnostic: DiagnosticReport | null;
  health: 'ok' | 'failing' | 'unknown';
}

interface HealthRow {
  last_test_ok: boolean | null;
  last_test_at: Date | null;
  last_test_error: string | null;
  last_diagnostic: DiagnosticReport | null;
  last_send_error: string | null;
  last_send_at: Date | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function getSmtpAccount(id: string): Promise<SmtpAccountDto> {
  const m = await mailboxRow(id);
  const h = await one<HealthRow>(`select * from mailcrm_mailbox_health where mailbox_id = $1`, [id]);
  const s = mailServers();
  return {
    mailboxId: id,
    inEnv: !!envMailboxFor(m.email),
    smtpHost: s.smtpHost,
    smtpPort: s.smtpPort,
    smtpStartTls: s.smtpStartTls,
    smtpSsl: s.smtpSecure,
    // Zoho logs in with the full address.
    smtpUsername: m.email,
    imapHost: s.imapHost,
    imapPort: s.imapPort,
    imapUsername: s.imapHost ? m.email : '',
    imapSsl: s.imapSsl,
    lastTestAt: iso(h?.last_test_at),
    lastTestOk: h?.last_test_ok ?? null,
    lastTestError: h?.last_test_error ?? '',
    lastSendError: h?.last_send_error ?? '',
    lastSendAt: iso(h?.last_send_at),
    lastDiagnostic: h?.last_diagnostic ?? null,
    health: deriveHealth({ lastSendError: h?.last_send_error, lastTestOk: h?.last_test_ok, lastTestAt: h?.last_test_at }),
  };
}

/** Every mailbox's connection settings (Quickly's GET /smtp/accounts). */
export async function listSmtpAccounts(): Promise<SmtpAccountDto[]> {
  const ids = await many<{ id: string }>(`select id from mailcrm_mailbox order by created_at, email`);
  const out: SmtpAccountDto[] = [];
  for (const { id } of ids) out.push(await getSmtpAccount(id));
  return out;
}

function notInEnv(): AppError {
  return new AppError(409, 'MAILBOX_NOT_IN_ENV', 'This mailbox is no longer in MAILCRM_MAILBOXES, so there is no password to connect with.');
}

async function saveTestResult(id: string, ok: boolean, error: string, diagnostic?: DiagnosticReport): Promise<Date> {
  const at = new Date();
  await exec(
    `insert into mailcrm_mailbox_health (mailbox_id, last_test_ok, last_test_at, last_test_error, last_diagnostic, last_send_error, updated_at)
     values ($1, $2, $3, $4, $5::jsonb, null, now())
     on conflict (mailbox_id) do update set
       last_test_ok = excluded.last_test_ok, last_test_at = excluded.last_test_at, last_test_error = excluded.last_test_error,
       last_diagnostic = coalesce(excluded.last_diagnostic, mailcrm_mailbox_health.last_diagnostic),
       -- A passing test means the transport works again: the old send error would keep it red.
       last_send_error = case when $2 then null else mailcrm_mailbox_health.last_send_error end,
       consecutive_failures = case when $2 then 0 else mailcrm_mailbox_health.consecutive_failures end,
       updated_at = now()`,
    [id, ok, at.toISOString(), error.slice(0, 2000), diagnostic ? JSON.stringify(diagnostic).slice(0, 200_000) : null],
  );
  if (ok) clearAuthCooldown(id);
  return at;
}

export interface TestResult {
  ok: boolean;
  smtp: { ok: boolean; error: string; detail: string };
  imap: { ok: boolean; error: string; detail: string };
  lastTestedAt: string;
}

/** The connection test: SMTP login, plus IMAP login when IMAP is set. */
export async function testMailbox(id: string): Promise<TestResult> {
  const m = await mailboxRow(id);
  const creds = smtpCredentials(m);
  if (!creds) throw notInEnv();
  const [smtp, imap] = await Promise.all([testSmtpConnection(creds, smtpPolicy()), testImapConnection(imapCredentials(m), smtpPolicy())]);
  const ok = smtp.ok && imap.ok;
  // Category text only: raw errors can carry server internals (Quickly's network-oracle fix).
  const stored = sanitizeConnectionError([smtp.error, imap.error].filter(Boolean).join('; '));
  const at = await saveTestResult(id, ok, stored);
  return {
    ok,
    smtp: { ok: smtp.ok, error: smtp.ok ? '' : sanitizeConnectionError(smtp.error), detail: smtp.detail },
    imap: { ok: imap.ok, error: imap.ok ? '' : sanitizeConnectionError(imap.error), detail: imap.detail },
    lastTestedAt: at.toISOString(),
  };
}

export async function diagnoseMailbox(id: string, toEmail?: string): Promise<DiagnosticReport> {
  const m = await mailboxRow(id);
  const creds = smtpCredentials(m);
  if (!creds) throw notInEnv();
  const imap = imapCredentials(m);
  cooldown(lastDiagnose, `mailbox:${id}`, 'diagnosing');
  const report = await withTimeout(
    diagnose({
      host: creds.host,
      port: creds.port,
      useSsl: creds.secure,
      useStartTls: creds.startTls,
      username: creds.username,
      password: creds.password,
      fromEmail: m.email,
      toEmail: toEmail || m.email,
      imapHost: imap?.host,
      imapPort: imap?.port,
      imapUsername: imap?.username,
      imapPassword: imap?.password,
      imapSsl: imap?.ssl,
      blockPrivate: !smtpPolicy().allowPrivateHosts,
    }),
    DIAGNOSE_HARD_TIMEOUT_MS,
    'Diagnose timed out',
  );
  await saveTestResult(id, report.ok, report.ok ? '' : sanitizeConnectionError(report.verdict), report);
  return report;
}

export interface SendTestResult {
  ok: boolean;
  messageId?: string;
  relayResponse?: string;
  error?: string;
  message?: string;
  lastSendAt: string;
}

/** A real message through the same path campaigns use, so "login works but Zoho refuses to send" shows. */
export async function sendTestEmail(id: string, toEmail: string): Promise<SendTestResult> {
  const m = await mailboxRow(id);
  if (!toEmail.includes('@')) throw Errors.validation('A valid toEmail is required');
  if (!smtpCredentials(m)) throw notInEnv();
  cooldown(lastSendTest, `mailbox:${id}`, 'sending a test');
  try {
    const r = await withTimeout(
      sendFromMailbox(m, {
        to: toEmail,
        subject: 'MailCRM test email',
        text: 'This is a test message sent by MailCRM\'s "Send test email" action.\n\nIf you can read this, the mailbox is delivering mail end to end.',
      }),
      SEND_TEST_TIMEOUT_MS,
      'The test send timed out — the relay did not answer in time.',
    );
    return {
      ok: true,
      messageId: r.messageId,
      relayResponse: r.relayResponse || '250 OK (accepted by the relay)',
      lastSendAt: new Date().toISOString(),
    };
  } catch (err) {
    const kind = isMailSendError(err) ? err.kind : 'timeout';
    return { ok: false, error: kind, message: (err as Error).message, lastSendAt: new Date().toISOString() };
  }
}
