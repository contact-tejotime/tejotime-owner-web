import { createCipheriv, createDecipheriv, pbkdf2, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import { pipeline } from 'node:stream/promises';

/**
 * The `.mcbk` backup file (docs/mailcrm.md §Backups). The layout follows Quickly's `.qbk` package
 * (app/backup_package.py) with our own magic, so the two can never be mistaken for each other:
 *
 *   magic "MAILCRMBK\x01" · flag (0 plain, 1 encrypted) · u32 hint length · hint (UTF-8, ≤200 chars)
 *   plain:      u32 manifest length · manifest JSON · body
 *   encrypted:  u32 preview length · preview JSON · salt (16) · nonce (12) ·
 *               AES-256-GCM( u32 manifest length · manifest JSON · body ) · tag (16)
 *
 * The key is PBKDF2-SHA256 of the password, 390,000 rounds, and everything before the salt is the
 * GCM additional data, so a changed hint or preview fails the tag like changed data does. The
 * preview is the manifest with mailbox addresses masked, readable without the password, so the owner
 * can see what a file holds before typing it in. The body (gzip of JSON lines, backup.ts) streams
 * through in chunks: nothing here holds a whole backup in memory.
 */

export const BACKUP_MAGIC = Buffer.from('MAILCRMBK\x01', 'latin1');
export const BACKUP_FORMAT_VERSION = 1;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_HINT_LENGTH = 200;
const MAX_HINT_BYTES = MAX_HINT_LENGTH * 4;
const MAX_MANIFEST_BYTES = 256 * 1024;
const FLAG_PLAIN = 0;
const FLAG_ENCRYPTED = 1;
const PBKDF2_ITERATIONS = 390_000;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;

export class BackupFormatError extends Error {}

export type BackupManifest = Record<string, unknown>;

/** Quickly's mask: the local part's first and last character, so "jane@acme.com" → "j***e@acme.com". */
export function maskEmail(email: string): string {
  const e = (email || '').trim();
  const at = e.indexOf('@');
  if (!e || at < 0) return '***';
  const local = e.slice(0, at);
  const domain = e.slice(at + 1) || '***';
  return `${local.length <= 1 ? '*' : `${local[0]}***${local[local.length - 1]}`}@${domain}`;
}

/** The manifest as anyone holding the file may read it: the same, with the addresses masked. */
export function previewOf(manifest: BackupManifest): BackupManifest {
  const out = { ...manifest };
  if (Array.isArray(out.mailboxEmails)) out.mailboxEmails = out.mailboxEmails.map((e) => maskEmail(String(e)));
  return out;
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    pbkdf2(Buffer.from(password, 'utf8'), salt, PBKDF2_ITERATIONS, 32, 'sha256', (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export function checkHint(hint: string | undefined | null): string {
  const h = (hint ?? '').trim();
  if ([...h].length > MAX_HINT_LENGTH) throw new BackupFormatError(`The password hint must be at most ${MAX_HINT_LENGTH} characters`);
  return h;
}

export function checkPassword(password: string | undefined | null): string {
  const p = (password ?? '').trim();
  if (p.length < MIN_PASSWORD_LENGTH) throw new BackupFormatError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  return p;
}

export interface PackOptions {
  manifest: BackupManifest;
  /** The body to wrap (backup.ts writes it: gzip of JSON lines). */
  bodyPath: string;
  outPath: string;
  encrypt: boolean;
  password?: string | null;
  hint?: string | null;
}

/** Wraps a body into a `.mcbk` file. Returns the file's size. */
export async function packBackup(opts: PackOptions): Promise<number> {
  const hint = Buffer.from(checkHint(opts.hint), 'utf8');
  const manifest = { ...opts.manifest, formatVersion: BACKUP_FORMAT_VERSION, encrypted: opts.encrypt };
  const mj = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (mj.length > MAX_MANIFEST_BYTES) throw new BackupFormatError('The backup summary is too large');
  const inner = Buffer.concat([u32(mj.length), mj]);
  const parts: Buffer[] = [BACKUP_MAGIC, Buffer.from([opts.encrypt ? FLAG_ENCRYPTED : FLAG_PLAIN]), u32(hint.length), hint];

  if (!opts.encrypt) {
    const header = Buffer.concat(parts);
    await pipeline(async function* () {
      yield header;
      yield inner;
      yield* createReadStream(opts.bodyPath);
    }, createWriteStream(opts.outPath));
    return (await fsp.stat(opts.outPath)).size;
  }

  const password = checkPassword(opts.password);
  const preview = Buffer.from(JSON.stringify(previewOf(manifest)), 'utf8');
  if (preview.length > MAX_MANIFEST_BYTES) throw new BackupFormatError('The backup summary is too large');
  parts.push(u32(preview.length), preview);
  const header = Buffer.concat(parts);
  const salt = randomBytes(SALT_LEN);
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(password, salt), nonce);
  cipher.setAAD(header);
  await pipeline(async function* () {
    yield header;
    yield salt;
    yield nonce;
    yield cipher.update(inner);
    for await (const chunk of createReadStream(opts.bodyPath)) yield cipher.update(chunk as Buffer);
    yield cipher.final();
    yield cipher.getAuthTag();
  }, createWriteStream(opts.outPath));
  return (await fsp.stat(opts.outPath)).size;
}

export interface BackupHeader {
  encrypted: boolean;
  hint: string;
  /** Readable without the password: the masked manifest. */
  preview: BackupManifest;
  /** Plain files only: the manifest itself. */
  manifest: BackupManifest | null;
  /** Bytes before the salt (encrypted) or before the manifest length (plain). */
  headerLength: number;
  size: number;
}

const notABackup = () => new BackupFormatError('This is not a MailCRM backup file');
const damaged = () => new BackupFormatError('The backup file is incomplete or damaged');

function parseJson(raw: Buffer): BackupManifest {
  try {
    const v = JSON.parse(raw.toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as BackupManifest;
  } catch {
    /* falls through */
  }
  throw damaged();
}

/** Reads the parts of a file that need no password: the flag, the hint and the summary. */
export async function readBackupHeader(path: string): Promise<BackupHeader> {
  const fh = await fsp.open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    const read = async (pos: number, len: number): Promise<Buffer> => {
      if (pos + len > size) throw damaged();
      const b = Buffer.alloc(len);
      const { bytesRead } = await fh.read(b, 0, len, pos);
      if (bytesRead !== len) throw damaged();
      return b;
    };
    if (size < BACKUP_MAGIC.length + 5) throw notABackup();
    const head = await read(0, BACKUP_MAGIC.length + 5);
    if (!head.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) throw notABackup();
    const flag = head[BACKUP_MAGIC.length];
    if (flag !== FLAG_PLAIN && flag !== FLAG_ENCRYPTED) throw notABackup();
    const hintLen = head.readUInt32BE(BACKUP_MAGIC.length + 1);
    if (hintLen > MAX_HINT_BYTES) throw damaged();
    let pos = BACKUP_MAGIC.length + 5;
    const hint = (await read(pos, hintLen)).toString('utf8');
    pos += hintLen;
    const lenAt = async (): Promise<number> => {
      const n = (await read(pos, 4)).readUInt32BE(0);
      if (n > MAX_MANIFEST_BYTES) throw damaged();
      pos += 4;
      return n;
    };
    if (flag === FLAG_ENCRYPTED) {
      const previewLen = await lenAt();
      const preview = parseJson(await read(pos, previewLen));
      pos += previewLen;
      if (size < pos + SALT_LEN + NONCE_LEN + 4 + TAG_LEN) throw damaged();
      return { encrypted: true, hint, preview, manifest: null, headerLength: pos, size };
    }
    const headerLength = pos;
    const manifestLen = await lenAt();
    const manifest = parseJson(await read(pos, manifestLen));
    return { encrypted: false, hint, preview: previewOf(manifest), manifest, headerLength, size };
  } finally {
    await fh.close();
  }
}

/**
 * Writes a file's body to `bodyPath` and returns its manifest. An encrypted file needs its password;
 * a wrong one (or any changed byte) fails the GCM tag, and the half-written body is deleted.
 */
export async function unpackBackup(path: string, bodyPath: string, password?: string | null): Promise<BackupManifest> {
  const header = await readBackupHeader(path);
  if (!header.encrypted) {
    const mlen = await manifestLength(path, header.headerLength);
    await pipeline(createReadStream(path, { start: header.headerLength + 4 + mlen }), createWriteStream(bodyPath));
    return header.manifest!;
  }
  const pw = (password ?? '').trim();
  if (!pw) throw new BackupFormatError('This backup is encrypted. Enter its password.');

  const fh = await fsp.open(path, 'r');
  let headerBytes: Buffer;
  let salt: Buffer;
  let nonce: Buffer;
  let tag: Buffer;
  try {
    headerBytes = Buffer.alloc(header.headerLength);
    await fh.read(headerBytes, 0, header.headerLength, 0);
    salt = Buffer.alloc(SALT_LEN);
    await fh.read(salt, 0, SALT_LEN, header.headerLength);
    nonce = Buffer.alloc(NONCE_LEN);
    await fh.read(nonce, 0, NONCE_LEN, header.headerLength + SALT_LEN);
    tag = Buffer.alloc(TAG_LEN);
    await fh.read(tag, 0, TAG_LEN, header.size - TAG_LEN);
  } finally {
    await fh.close();
  }
  const decipher = createDecipheriv('aes-256-gcm', await deriveKey(pw, salt), nonce);
  decipher.setAAD(headerBytes);
  decipher.setAuthTag(tag);

  // The first plaintext bytes are the manifest's length and the manifest; the rest is the body.
  let prefix: Buffer | null = Buffer.alloc(0);
  let manifest: BackupManifest | null = null;
  const take = (chunk: Buffer): Buffer => {
    if (prefix === null) return chunk;
    prefix = Buffer.concat([prefix, chunk]);
    if (prefix.length < 4) return Buffer.alloc(0);
    const mlen = prefix.readUInt32BE(0);
    if (mlen > MAX_MANIFEST_BYTES) throw new BackupFormatError('Wrong password, or the file is damaged');
    if (prefix.length < 4 + mlen) return Buffer.alloc(0);
    manifest = parseJson(prefix.subarray(4, 4 + mlen));
    const rest = prefix.subarray(4 + mlen);
    prefix = null;
    return rest;
  };
  try {
    await pipeline(async function* () {
      for await (const chunk of createReadStream(path, { start: header.headerLength + SALT_LEN + NONCE_LEN, end: header.size - TAG_LEN - 1 })) {
        const out = take(decipher.update(chunk as Buffer));
        if (out.length) yield out;
      }
      const last = take(decipher.final());
      if (last.length) yield last;
    }, createWriteStream(bodyPath));
  } catch (err) {
    await fsp.rm(bodyPath, { force: true });
    if (err instanceof BackupFormatError) throw err;
    throw new BackupFormatError('Wrong password, or the file is damaged');
  }
  if (!manifest) {
    await fsp.rm(bodyPath, { force: true });
    throw damaged();
  }
  return manifest;
}

async function manifestLength(path: string, at: number): Promise<number> {
  const fh = await fsp.open(path, 'r');
  try {
    const b = Buffer.alloc(4);
    await fh.read(b, 0, 4, at);
    return b.readUInt32BE(0);
  } finally {
    await fh.close();
  }
}
