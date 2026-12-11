import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env';

/**
 * S3-compatible object storage (Railway Buckets), shared by the owner uploads
 * route and the admin panel's provisioning uploads.
 *
 * The bucket is PRIVATE — Railway has no public-object mode — so we never hand
 * out a bucket URL directly. Writes use a short-lived signed PUT the client
 * uploads to; reads go through this API's GET /media/* route, which redirects to
 * a freshly signed GET. That keeps the URL we persist in the database stable
 * forever while the bytes still stream straight from the bucket.
 */

const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  },
  // AWS SDK ≥3.729 signs PutObject with flexible checksums by default. That bakes a
  // Content-MD5 / crc32 into the *presigned* URL computed over an empty body; MinIO (and
  // other S3-compat stores) then return BadDigest when the real file bytes arrive. We only
  // need content-type on the signature — turn checksums off unless the API requires them.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

export const IMAGE_MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** Max image size accepted for a signed upload (bytes). */
export const MAX_IMAGE_BYTES = 5_000_000;

/** Public path prefix served by the media router. */
export const MEDIA_PATH = '/media';

/** The permanent, database-safe URL for an object key. */
export function mediaUrl(fileKey: string): string {
  return `${env.APP_BASE_URL.replace(/\/+$/, '')}${MEDIA_PATH}/${fileKey}`;
}

export interface SignedUpload {
  uploadUrl: string; // absolute — the client PUTs the file bytes here
  fileKey: string;
  publicUrl: string; // stable /media/... URL, safe to persist
}

/** Create a signed upload URL for a new object at `<keyPrefix>/<uuid>.<ext>`. */
export async function signUpload(contentType: string, keyPrefix: string): Promise<SignedUpload> {
  const ext = IMAGE_MIME_EXT[contentType];
  if (!ext) throw new Error('Unsupported content type');

  const fileKey = `${keyPrefix}/${randomUUID()}.${ext}`;
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey, ContentType: contentType }),
    { expiresIn: env.S3_UPLOAD_URL_TTL },
  );

  return { uploadUrl, fileKey, publicUrl: mediaUrl(fileKey) };
}

export interface UploadedObject {
  fileKey: string;
  publicUrl: string; // stable /media/... URL, safe to persist
}

/**
 * Upload bytes to a new object straight from the server (no presigned round-trip). Used by
 * "autofill store from a business name" to copy a Google Places photo into our own bucket — the
 * admin-panel never sees the bytes, so a presigned PUT it would have to perform is pointless here.
 * Mirrors signUpload's key shape (`<keyPrefix>/<uuid>.<ext>`) and content-type allow-list.
 */
export async function uploadBuffer(contentType: string, keyPrefix: string, bytes: Buffer): Promise<UploadedObject> {
  const ext = IMAGE_MIME_EXT[contentType];
  if (!ext) throw new Error('Unsupported content type');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('File too large');

  const fileKey = `${keyPrefix}/${randomUUID()}.${ext}`;
  await s3.send(
    new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey, ContentType: contentType, Body: bytes }),
  );
  return { fileKey, publicUrl: mediaUrl(fileKey) };
}

/**
 * Sign a short-lived GET for an existing object — used by the /media redirect. WACRM passes a
 * filename so a document downloads under its own name rather than the key's uuid.
 */
export function signDownload(fileKey: string, opts: { filename?: string; expiresIn?: number } = {}): Promise<string> {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: fileKey,
      ...(opts.filename
        ? { ResponseContentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(opts.filename)}` }
        : {}),
    }),
    { expiresIn: opts.expiresIn ?? env.S3_DOWNLOAD_URL_TTL },
  );
}

// ---- Private objects of any type (WACRM chat media, docs/wacrm.md) ------------------------------
// The helpers above only take the three image types the public pages use. WACRM stores voice
// notes, videos and PDFs too, under `wacrm/…`, a prefix the public /media route never serves
// (its KEY_PATTERN): those objects are read only through the owner-only /admin/wacrm/media route.

/** A signed PUT for an exact key and content type, for the browser to upload a chat attachment. */
export function signPutObject(fileKey: string, contentType: string): Promise<string> {
  return getSignedUrl(s3, new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey, ContentType: contentType }), {
    expiresIn: env.S3_UPLOAD_URL_TTL,
  });
}

/** Writes bytes to an exact key from the server (an inbound WhatsApp file copied from Meta). */
export async function putObject(fileKey: string, contentType: string, bytes: Buffer): Promise<void> {
  await s3.send(new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey, ContentType: contentType, Body: bytes }));
}

/** Reads an object, refusing anything over `maxBytes`. Null when it does not exist. */
export async function getObjectBytes(
  fileKey: string,
  maxBytes: number,
): Promise<{ bytes: Buffer; contentType: string } | null> {
  try {
    const out = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey }));
    if (out.ContentLength !== undefined && out.ContentLength > maxBytes) throw new Error('File too large');
    const bytes = Buffer.from(await out.Body!.transformToByteArray());
    if (bytes.length > maxBytes) throw new Error('File too large');
    return { bytes, contentType: out.ContentType || 'application/octet-stream' };
  } catch (err) {
    if ((err as { name?: string })?.name === 'NoSuchKey') return null;
    throw err;
  }
}

// ---- Large private files (MailCRM backups, docs/mailcrm.md §Backups) ----------------------------
// Backups live under `mailcrm/backups/`, a prefix the public /media route never serves. They can be
// hundreds of megabytes, so they go up from a file and come down as a stream, never as one Buffer.

export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date | null;
}

/** Every object under a prefix (paged through ListObjectsV2), up to `max`. */
export async function listObjects(prefix: string, max = 1000): Promise<StoredObject[]> {
  const out: StoredObject[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: env.S3_BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 }),
    );
    for (const o of page.Contents ?? []) {
      if (o.Key) out.push({ key: o.Key, size: Number(o.Size ?? 0), lastModified: o.LastModified ?? null });
      if (out.length >= max) return out;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** Deletes an object. S3 answers success for a key that is already gone. */
export async function deleteObject(fileKey: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey }));
}

/** Files up to this size go up as one plain PUT, which every S3-compatible store accepts. */
const BUFFERED_PUT_BYTES = 64 * 1024 * 1024;

/** Uploads a file from disk; a large one streams instead of being read into memory. */
export async function putObjectFile(fileKey: string, contentType: string, path: string, size: number): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: fileKey,
      ContentType: contentType,
      ContentLength: size,
      Body: size <= BUFFERED_PUT_BYTES ? await readFile(path) : createReadStream(path),
    }),
  );
}

/** An object as a stream, with its size. Null when it does not exist. */
export async function getObjectStream(
  fileKey: string,
): Promise<{ stream: Readable; size: number | null; contentType: string } | null> {
  try {
    const out = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: fileKey }));
    if (!out.Body) return null;
    return {
      stream: out.Body as Readable,
      size: out.ContentLength ?? null,
      contentType: out.ContentType || 'application/octet-stream',
    };
  } catch (err) {
    if ((err as { name?: string })?.name === 'NoSuchKey') return null;
    throw err;
  }
}
