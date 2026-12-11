import { z } from 'zod';

/**
 * MailCRM's mailboxes, declared in env (`MAILCRM_MAILBOXES`, docs/mailcrm.md §Mailboxes). MailCRM
 * sends through Zoho Mail only (owner decision, 2026-12-10), so an entry is just the address, its
 * Zoho app password and an optional sender name; the servers are MAILCRM_SMTP_* / MAILCRM_IMAP_*,
 * shared by every mailbox. This is the ONLY way a mailbox gets into MailCRM: the panel can't add one.
 *
 * Pure (no env, no database) so env.ts can validate it at boot and stop the process on a bad entry,
 * the same as every other variable there: a missing password must fail the deploy, not the first
 * send hours later.
 */

const email = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(320)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'not an email address');

const entry = z
  .object({
    email,
    /** The sender name recipients see. Left out, the panel's value (at first the address's local part). */
    name: z.string().trim().max(200).optional(),
    /** A Zoho app-specific password (Zoho → My Account → Security → App passwords). Zoho logs in with the full address. */
    password: z.string().min(1).max(1000),
  })
  .strict();

export type EnvMailbox = z.infer<typeof entry>;

export const envMailboxListSchema = z
  .array(entry)
  .max(500)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((m, i) => {
      if (seen.has(m.email)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'email'], message: `duplicate mailbox ${m.email}` });
      }
      seen.add(m.email);
    });
  });

export type ParsedMailboxes = { ok: true; mailboxes: EnvMailbox[] } | { ok: false; error: string };

/** Blank means none. A value that is not a JSON array of valid entries is an error, never "none". */
export function parseEnvMailboxes(raw: string | undefined): ParsedMailboxes {
  const text = (raw ?? '').trim();
  if (!text) return { ok: true, mailboxes: [] };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'MAILCRM_MAILBOXES is not valid JSON' };
  }
  const parsed = envMailboxListSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // The path names the entry and field, never the value: a password must not reach the logs.
    return { ok: false, error: `MAILCRM_MAILBOXES[${issue.path.join('.')}]: ${issue.message}` };
  }
  return { ok: true, mailboxes: parsed.data };
}

/**
 * 465 is implicit TLS and 587 STARTTLS (Zoho offers both); any other port gets STARTTLS. With
 * `allowPlain` (MAILCRM_SMTP_ALLOW_PLAIN, tests only) another port runs without TLS, for a local
 * stand-in server; 465 and 587 keep their TLS even then, so a stray flag can't strip Zoho's.
 */
export function inferSmtpTls(portNumber: number, allowPlain = false): { secure: boolean; startTls: boolean } {
  if (portNumber === 465) return { secure: true, startTls: false };
  if (portNumber === 587 || !allowPlain) return { secure: false, startTls: true };
  return { secure: false, startTls: false };
}
