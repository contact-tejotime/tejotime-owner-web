import { randomUUID } from 'node:crypto';
import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { downloadWhatsAppMedia, getWhatsAppMediaInfo } from '../../integrations/whatsapp';
import { putObject, signDownload, signPutObject } from '../../integrations/storage';
import { extensionForMime } from '../../lib/wacrm-inbound';

/**
 * WACRM chat media (docs/wacrm.md). Every file lives in the private bucket under `wacrm/…`, a
 * prefix the public /media route never serves (media.routes.ts KEY_PATTERN), and is read only
 * through the owner-only `/admin/wacrm/media/*` route, which signs a short GET.
 *
 *   inbound   Meta keeps a store's photo/voice note/PDF only for a while, behind its token. The
 *             webhook stores Meta's id; right after it commits, the file is copied to
 *             `wacrm/inbound/…` (mirrorInboundMedia). A 5-minute sweep retries anything missed,
 *             up to MAX_ATTEMPTS. Until a copy exists the inbox streams it from Meta on demand.
 *   outbound  The browser PUTs an attachment to a signed URL for `wacrm/outbound/…`, then sends;
 *             Meta fetches it through a fresh signed link.
 */

/** Larger inbound files (only documents can be) stay on Meta and are streamed when opened. */
export const MIRROR_MAX_BYTES = 25_000_000;
const MAX_ATTEMPTS = 5;

/** What Meta accepts per kind, and the caps it enforces (bytes). */
export const OUTBOUND_MEDIA: Record<string, { kind: 'image' | 'video' | 'audio' | 'document'; maxBytes: number }> = {
  'image/jpeg': { kind: 'image', maxBytes: 5_000_000 },
  'image/png': { kind: 'image', maxBytes: 5_000_000 },
  'image/webp': { kind: 'image', maxBytes: 5_000_000 },
  'video/mp4': { kind: 'video', maxBytes: 16_000_000 },
  'video/3gpp': { kind: 'video', maxBytes: 16_000_000 },
  'audio/ogg': { kind: 'audio', maxBytes: 16_000_000 },
  'audio/mpeg': { kind: 'audio', maxBytes: 16_000_000 },
  'audio/mp4': { kind: 'audio', maxBytes: 16_000_000 },
  'audio/aac': { kind: 'audio', maxBytes: 16_000_000 },
  'audio/amr': { kind: 'audio', maxBytes: 16_000_000 },
  'application/pdf': { kind: 'document', maxBytes: 100_000_000 },
  'application/msword': { kind: 'document', maxBytes: 100_000_000 },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { kind: 'document', maxBytes: 100_000_000 },
  'application/vnd.ms-excel': { kind: 'document', maxBytes: 100_000_000 },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { kind: 'document', maxBytes: 100_000_000 },
  'application/vnd.ms-powerpoint': { kind: 'document', maxBytes: 100_000_000 },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { kind: 'document', maxBytes: 100_000_000 },
  'text/plain': { kind: 'document', maxBytes: 100_000_000 },
  'text/csv': { kind: 'document', maxBytes: 100_000_000 },
};

/** The base MIME type, lower case ("audio/ogg; codecs=opus" → "audio/ogg"). */
export function baseMime(mime: string | null | undefined): string {
  return (mime ?? '').split(';')[0].trim().toLowerCase();
}

/** Every WACRM key the media route will sign: no `..`, nothing outside `wacrm/`. */
export const WACRM_KEY_PATTERN = /^wacrm\/(?:inbound|outbound|template)\/[A-Za-z0-9_\-/]+\.[a-z0-9]{1,5}$/;

/**
 * The URL the admin panel's UI uses for a message's file (its BFF forwards `/api/wacrm/*` here).
 * Our S3 copy when there is one, else Meta's file through this API.
 */
export function mediaUrlFor(row: { media_key: string | null; media_id: string | null }): string | null {
  if (row.media_key) return `/api/wacrm/media/${row.media_key}`;
  if (row.media_id) return `/api/wacrm/media/meta/${encodeURIComponent(row.media_id)}`;
  return null;
}

/** A signed PUT for one outbound attachment. The type and size are checked against Meta's limits. */
export async function signChatUpload(input: { contentType: string; size: number }) {
  const mime = baseMime(input.contentType);
  const rule = OUTBOUND_MEDIA[mime];
  if (!rule) throw Errors.validation('WhatsApp cannot send this type of file');
  if (input.size > rule.maxBytes) {
    throw Errors.validation(`This file is too large for WhatsApp (${Math.floor(rule.maxBytes / 1_000_000)} MB at most)`);
  }
  const now = new Date();
  const key = `wacrm/outbound/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.${extensionForMime(mime)}`;
  return { uploadUrl: await signPutObject(key, mime), key, kind: rule.kind, contentType: mime, mediaUrl: `/api/wacrm/media/${key}` };
}

/** The owner-only redirect target for a stored file. */
export async function signedMediaUrl(key: string): Promise<string> {
  if (!WACRM_KEY_PATTERN.test(key) || key.includes('..')) throw Errors.notFound('Not found');
  const row = await one<{ media_filename: string | null }>(
    'select media_filename from wacrm_message where media_key = $1 limit 1',
    [key],
  );
  // Short-lived: the page asks again when it next renders the message.
  return signDownload(key, { filename: row?.media_filename ?? undefined, expiresIn: 300 });
}

/**
 * Streams an inbound file from Meta while it has no S3 copy. Only ids WACRM itself received are
 * served, so this cannot be used to fetch arbitrary media from the WhatsApp account.
 */
export async function metaMediaBytes(mediaId: string): Promise<{ bytes: Buffer; contentType: string; filename: string | null }> {
  const row = await one<{ id: string; media_type: string | null; media_filename: string | null }>(
    'select id, media_type, media_filename from wacrm_message where media_id = $1 limit 1',
    [mediaId],
  );
  if (!row) throw Errors.notFound('Not found');
  const info = await getWhatsAppMediaInfo(mediaId);
  if (!info.ok) throw info.reason === 'not_found' ? Errors.gone('MEDIA_GONE', 'WhatsApp no longer has this file') : Errors.notFound('Not available');
  const file = await downloadWhatsAppMedia(info.url, 100_000_000);
  if (!file.ok) throw Errors.notFound('Not available');
  return { bytes: file.bytes, contentType: row.media_type || info.mimeType || file.contentType, filename: row.media_filename };
}

/**
 * Copies one inbound file from Meta to S3. Claims the row first (attempts + 1), so the webhook's
 * copy and the sweep never both download it. Never throws.
 */
export async function mirrorInboundMedia(messageId: string): Promise<'mirrored' | 'skipped' | 'failed' | 'none'> {
  try {
    const row = await one<{ media_id: string; media_type: string | null; created_at: Date }>(
      `update wacrm_message set media_attempts = media_attempts + 1
        where id = $1 and media_id is not null and media_key is null and media_attempts < $2
        returning media_id, media_type, created_at`,
      [messageId, MAX_ATTEMPTS],
    );
    if (!row) return 'none';
    const info = await getWhatsAppMediaInfo(row.media_id);
    if (!info.ok) return info.reason === 'not_found' ? giveUp(messageId) : 'failed';
    if (info.fileSize !== null && info.fileSize > MIRROR_MAX_BYTES) return giveUp(messageId);
    const file = await downloadWhatsAppMedia(info.url, MIRROR_MAX_BYTES);
    if (!file.ok) return file.reason === 'too_large' || file.reason === 'not_found' ? giveUp(messageId) : 'failed';
    const mime = baseMime(row.media_type || info.mimeType || file.contentType);
    const d = row.created_at;
    const key = `wacrm/inbound/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${messageId}.${extensionForMime(mime)}`;
    await putObject(key, mime || 'application/octet-stream', file.bytes);
    await exec('update wacrm_message set media_key = $2, updated_at = now() where id = $1', [messageId, key]);
    return 'mirrored';
  } catch (err) {
    logger.warn({ err, messageId }, 'WACRM: inbound media copy failed');
    return 'failed';
  }
}

/** Too large or gone on Meta: stop retrying; the inbox streams it from Meta while Meta still has it. */
async function giveUp(messageId: string): Promise<'skipped'> {
  await exec('update wacrm_message set media_attempts = $2 where id = $1', [messageId, MAX_ATTEMPTS]);
  return 'skipped';
}

/** Copies after the webhook's transaction has committed, without holding up the 200 to Meta. */
export function queueMediaMirror(messageId: string): void {
  setImmediate(() => {
    void mirrorInboundMedia(messageId);
  });
}

/** The scheduler's 5-minute retry: up to `limit` files from the last 30 days still without a copy. */
export async function mirrorSweep(limit = 20): Promise<number> {
  const rows = await many<{ id: string }>(
    `select id from wacrm_message
      where media_id is not null and media_key is null and media_attempts < $1
        and created_at > now() - interval '30 days'
      order by created_at
      limit $2`,
    [MAX_ATTEMPTS, limit],
  );
  let mirrored = 0;
  for (const r of rows) if ((await mirrorInboundMedia(r.id)) === 'mirrored') mirrored++;
  return mirrored;
}
