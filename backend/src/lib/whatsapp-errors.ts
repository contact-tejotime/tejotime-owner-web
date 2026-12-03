/**
 * Meta WhatsApp Cloud API error codes → a reason the platform owner can act on, for the Failed tab
 * (docs/whatsapp-marketing.md). A failure reaches us two ways — the send call's own error, and a
 * later "failed" status on the webhook — and both carry the same codes.
 *
 * The non-numeric codes are ours: a send that never reached Meta, or one we stopped ourselves.
 * Import-free.
 */
const REASONS: Record<string, string> = {
  // The number
  '131026': 'Not on WhatsApp, or this number cannot receive messages',
  '133010': 'This number is not registered on WhatsApp',
  '131021': 'Sender and recipient are the same number',
  '131030': 'Number not on the allowed test list (the Meta app is in development mode)',
  // The template
  '132000': "The variables don't match the approved template",
  '132001': 'Template not found — check its name and language in WhatsApp Manager',
  '132005': 'The message is too long once the variables are filled in',
  '132007': 'The template breaks a WhatsApp policy',
  '132012': 'A variable is in the wrong format for the approved template',
  '132015': 'The template is paused by Meta (low quality)',
  '132016': 'The template is disabled by Meta',
  '131008': 'A required template value is missing',
  '131009': 'A template value is not valid',
  '100': 'Invalid request — usually a bad phone number or template value',
  // Limits and the account
  '130429': 'Rate limit — messages were sent too fast',
  '131056': 'Too many messages to this number in a short time',
  '131048': 'Spam rate limit — WhatsApp is restricting our number',
  '131049': 'Meta held this marketing message back (per-person marketing limit)',
  '131050': 'The store has turned off marketing messages from us in WhatsApp',
  '131042': 'Payment problem on the WhatsApp Business account',
  '131031': 'The WhatsApp Business account is locked',
  '368': 'Our WhatsApp account is temporarily blocked for a policy violation',
  '190': 'The access token expired or was revoked — update WHATSAPP_ACCESS_TOKEN',
  '131000': 'Something went wrong at WhatsApp — try again',
  '131016': 'WhatsApp is temporarily unavailable — try again',
  // Ours
  country_not_allowed: 'The number is not in an allowed WhatsApp country (WHATSAPP_COUNTRY_CODES)',
  network: 'Could not reach WhatsApp; not resent, in case it was delivered',
  interrupted: 'Interrupted by a server restart; not resent, in case it was delivered',
  unknown: 'WhatsApp refused the message without a reason',
  // Skipped (never sent): the store changed between "Send" and its turn in the queue.
  opted_out: 'Not sent: the store opted out before its turn',
  invalid: 'Not sent: the number was marked invalid before its turn',
  // Skipped by a WACRM "Retry failed": the store's number changed since the send (docs/wacrm.md).
  other_country: 'Not retried: the number is no longer in a WhatsApp country',
  duplicate: 'Not retried: another store in this broadcast now has the same number',
  demo: 'Not retried: a demo store',
};

/** The plain-English reason for a failure, falling back to Meta's own wording. */
export function plainErrorReason(code: string | null | undefined, metaMessage?: string | null): string {
  const known = code ? REASONS[code] : undefined;
  if (known) return known;
  if (metaMessage && metaMessage.trim()) return metaMessage.trim();
  return code ? `WhatsApp error ${code}` : REASONS.unknown;
}

/** Throttling errors: the message is put back in the queue instead of failing (up to 3 tries). */
export const RATE_LIMIT_CODES: ReadonlySet<string> = new Set(['130429', '131056']);

/** Meta saying the store has stopped our marketing: treated like a Stop reply. */
export const MARKETING_STOPPED_CODES: ReadonlySet<string> = new Set(['131050']);
