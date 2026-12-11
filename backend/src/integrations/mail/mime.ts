import { randomBytes } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';

/**
 * Builds the RFC 822 message MailCRM sends over Zoho's SMTP (docs/mailcrm.md §Sending): a text part
 * with an HTML alternative, quoted-printable, our own Message-ID, the reply headers and the
 * List-Unsubscribe pair. Nothing here knows about the transport.
 */

export interface ComposeInput {
  from: string;
  fromName?: string;
  to: string;
  subject: string;
  /** At least one of text/html. With only html, a text part is derived by nodemailer. */
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string | null;
  references?: string[];
  /** https URL of the unsubscribe page; adds `List-Unsubscribe`. */
  listUnsubscribeUrl?: string | null;
  /** RFC 8058 one-click: adds `List-Unsubscribe-Post`. Ignored without a URL. */
  oneClickUnsubscribe?: boolean;
  headers?: Record<string, string>;
}

export interface ComposedMessage {
  raw: Buffer;
  messageId: string;
}

/** `<id>` form, first token only; '' for blank. Matches Quickly's normalise_message_id. */
export function normaliseMessageId(raw: string | null | undefined): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  let id = v.split(/\s+/)[0]!;
  if (!id.startsWith('<')) id = `<${id}`;
  if (!id.endsWith('>')) id = `${id}>`;
  return id;
}

/** `<ts.pid.rand@domain>`: the sender's domain, so the id never names this server. */
export function newMessageId(fromEmail: string): string {
  const domain = fromEmail.split('@')[1]?.trim().toLowerCase() || 'mailcrm.local';
  return `<${Date.now()}.${process.pid}.${randomBytes(6).toString('hex')}@${domain}>`;
}

export async function composeMessage(input: ComposeInput): Promise<ComposedMessage> {
  const messageId = normaliseMessageId(input.messageId) || newMessageId(input.from);
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.listUnsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${input.listUnsubscribeUrl}>`;
    if (input.oneClickUnsubscribe) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  const references = (input.references ?? []).map(normaliseMessageId).filter(Boolean);
  const inReplyTo = normaliseMessageId(input.inReplyTo);

  const composer = new MailComposer({
    from: input.fromName ? { name: input.fromName, address: input.from } : input.from,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
    messageId,
    inReplyTo: inReplyTo || undefined,
    references: references.length ? references.join(' ') : undefined,
    headers,
    textEncoding: 'quoted-printable',
    // Never let nodemailer read a file or URL named inside a message body.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const raw = await new Promise<Buffer>((resolve, reject) => {
    composer.compile().build((err, message) => (err ? reject(err) : resolve(message)));
  });
  return { raw, messageId };
}
