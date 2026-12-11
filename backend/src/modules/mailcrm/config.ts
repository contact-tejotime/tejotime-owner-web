import { env } from '../../config/env';
import { API_PREFIX } from '../../config/constants';
import { inferSmtpTls, parseEnvMailboxes, type EnvMailbox } from '../../lib/mailcrm-mailbox-config';
import type { SmtpPolicy } from '../../integrations/mail/smtp';

/** MailCRM's env-derived configuration, read in one place (docs/mailcrm.md §Configuration). */

/** Tracking links and unsubscribe pages hang off this. */
export function publicBaseUrl(): string {
  return (env.MAILCRM_PUBLIC_BASE_URL ?? env.APP_BASE_URL).replace(/\/+$/, '');
}

export const PUBLIC_PREFIX = `${API_PREFIX}/public/mailcrm`;

export function publicUrl(path: string): string {
  return `${publicBaseUrl()}${PUBLIC_PREFIX}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Where a mailbox's tracking pixel, click redirects and unsubscribe page live (Quickly's
 * get_inbox_tracking_base), first match wins:
 *  - a connected Beacon relay: its own origin, which serves `/o/`, `/c/` and `/u/` at its root;
 *  - the mailbox's tracking domain: a CNAME to this API's host, served over https;
 *  - the API's public address.
 * `/o/…`, `/c/…` and `/u/…` are appended to this.
 */
export function trackingBaseFor(mailbox: {
  tracking_domain?: string | null;
  beacon_connected?: boolean | null;
  beacon_base_url?: string | null;
}): string {
  const beacon = (mailbox.beacon_base_url ?? '').trim().replace(/\/+$/, '');
  if (mailbox.beacon_connected && beacon) return beacon;
  const domain = (mailbox.tracking_domain ?? '').trim();
  return domain ? `https://${domain}${PUBLIC_PREFIX}` : `${publicBaseUrl()}${PUBLIC_PREFIX}`;
}

/**
 * The unsubscribe link of a preview or test email: the placeholder page saying nothing changed.
 * A Beacon relay does not know that placeholder, so behind one the link comes here instead.
 */
export function previewUnsubscribeUrl(mailbox: Parameters<typeof trackingBaseFor>[0] | null | undefined): string {
  const m = mailbox ?? {};
  const base = m.beacon_connected && (m.beacon_base_url ?? '').trim() ? `${publicBaseUrl()}${PUBLIC_PREFIX}` : trackingBaseFor(m);
  return `${base}/u/preview`;
}

/** The hostname a tracking domain's CNAME points at: this API's public host, without its port. */
export function cnameTarget(): string {
  try {
    return new URL(publicBaseUrl()).hostname;
  } catch {
    return publicBaseUrl();
  }
}

/**
 * The SMTP host comes from env, never from a request, so the private-address check (an SSRF guard
 * for hosts an admin types) has nothing to guard; it stays off so a test can point at 127.0.0.1.
 */
export function smtpPolicy(): SmtpPolicy {
  return { allowPrivateHosts: true, allowPlain: env.MAILCRM_SMTP_ALLOW_PLAIN, timeoutSeconds: 0 };
}

export interface MailServers {
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpStartTls: boolean;
  /** Blank = no IMAP: the mailboxes send only, and nothing reads their replies. */
  imapHost: string;
  imapPort: number;
  imapSsl: boolean;
}

/** Zoho Mail's servers (MAILCRM_SMTP_* / MAILCRM_IMAP_*), shared by every mailbox. */
export function mailServers(): MailServers {
  const tls = inferSmtpTls(env.MAILCRM_SMTP_PORT, env.MAILCRM_SMTP_ALLOW_PLAIN);
  return {
    smtpHost: env.MAILCRM_SMTP_HOST,
    smtpPort: env.MAILCRM_SMTP_PORT,
    smtpSecure: tls.secure,
    smtpStartTls: tls.startTls,
    imapHost: env.MAILCRM_IMAP_HOST,
    imapPort: env.MAILCRM_IMAP_PORT,
    // 143 is IMAP's plain/STARTTLS port; everything else (Zoho: 993) is implicit SSL.
    imapSsl: env.MAILCRM_IMAP_PORT !== 143,
  };
}

let parsed: EnvMailbox[] | null = null;

/** MAILCRM_MAILBOXES, validated at boot by config/env.ts (so this cannot fail here). */
export function envMailboxes(): EnvMailbox[] {
  if (!parsed) {
    const r = parseEnvMailboxes(env.MAILCRM_MAILBOXES);
    parsed = r.ok ? r.mailboxes : [];
  }
  return parsed;
}

export function envMailboxFor(email: string): EnvMailbox | undefined {
  const e = email.trim().toLowerCase();
  return envMailboxes().find((m) => m.email === e);
}

/** Tests: re-read the env. */
export function resetConfigCache(): void {
  parsed = null;
}
