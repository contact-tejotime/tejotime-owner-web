import type { ImapCredentials, SmtpCredentials } from '../../integrations/mail/types';
import { envMailboxFor, mailServers } from './config';

/**
 * Where a mailbox's secrets come from (docs/mailcrm.md §Credentials): the env file, every time.
 * MailCRM sends through Zoho Mail only; a mailbox's Zoho app password is in MAILCRM_MAILBOXES and the
 * servers in MAILCRM_SMTP_* / MAILCRM_IMAP_*. Nothing is stored in the database, so there is nothing
 * to seal, and nothing here ever reaches an API response: callers get credentials to connect with.
 */

/** 15 minutes without sending after Zoho refused the credentials (Quickly's cooldown). */
const AUTH_COOLDOWN_MS = 15 * 60_000;
const authCooldown = new Map<string, number>();

export function setAuthCooldown(mailboxId: string): void {
  authCooldown.set(mailboxId, Date.now() + AUTH_COOLDOWN_MS);
}

export function clearAuthCooldown(mailboxId: string): void {
  authCooldown.delete(mailboxId);
}

export function inAuthCooldown(mailboxId: string): boolean {
  const until = authCooldown.get(mailboxId);
  if (!until) return false;
  if (until < Date.now()) {
    authCooldown.delete(mailboxId);
    return false;
  }
  return true;
}

export interface MailboxIdentity {
  id: string;
  email: string;
}

/** Null when the address is no longer in MAILCRM_MAILBOXES (a detached mailbox can't send). */
export function smtpCredentials(m: MailboxIdentity): SmtpCredentials | null {
  const e = envMailboxFor(m.email);
  if (!e) return null;
  const s = mailServers();
  return { host: s.smtpHost, port: s.smtpPort, secure: s.smtpSecure, startTls: s.smtpStartTls, username: e.email, password: e.password };
}

/** Null = no IMAP (MAILCRM_IMAP_HOST blank, or the mailbox left env): no reply sync for it. */
export function imapCredentials(m: MailboxIdentity): ImapCredentials | null {
  const e = envMailboxFor(m.email);
  const s = mailServers();
  if (!e || !s.imapHost) return null;
  return { host: s.imapHost, port: s.imapPort, ssl: s.imapSsl, username: e.email, password: e.password };
}
