import { createReadStream, mkdtempSync, promises as fsp, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * MailCRM backups (docs/mailcrm.md §Backups): the `.mcbk` codec, the cron schedule and the masked
 * webhook header. The database half (dump → restore) runs against a real Postgres in
 * scripts/smoke-mailcrm-ops.mjs. Proves:
 *   - a plain and an encrypted file round-trip byte for byte, and the summary is readable without
 *     the password, with the mailbox addresses masked;
 *   - a wrong password, a changed hint, a flipped ciphertext byte and a cut-off file all fail;
 *   - the cron matcher: five fields, ranges, steps, names, 7 = Sunday, the either-day rule, no run on
 *     31 February, and the next run computed on the owner's clock;
 *   - an uploaded backup is kept for 15 minutes for the admin who uploaded it, and a new upload
 *     replaces it.
 */

vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(async () => 1),
  many: vi.fn(async () => []),
  one: vi.fn(async () => null),
  transaction: vi.fn(),
  pool: { on: vi.fn() },
}));

const TEST_ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
  S3_ENDPOINT: 'https://example.storageapi.dev',
  S3_ACCESS_KEY_ID: 'test-access-key-id',
  S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
  S3_BUCKET: 'test-bucket',
  JWT_ACCESS_SECRET: 'test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret',
  CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
  TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
  PUBLIC_WEB_URL: 'https://www.tejotime.com',
  WHATSAPP_ENABLED: 'false',
  ENCRYPTION_DATA_KEY: '',
  MAILCRM_MODE: 'production',
  MAILCRM_MAILBOXES: '',
  MAILCRM_TEST_TO: '',
  MAILCRM_SMTP_HOST: '',
  MAILCRM_SMTP_PORT: '',
  MAILCRM_IMAP_HOST: 'imappro.zoho.in',
  MAILCRM_IMAP_PORT: '',
  CORS_ALLOWED_ORIGINS: '',
};

const originalEnv = { ...process.env };
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'mailcrm-backup-test-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env = originalEnv;
});
beforeEach(() => {
  process.env = { ...originalEnv, ...TEST_ENV };
});

const MANIFEST = {
  backedUpAt: '2026-12-11T03:00:00.000Z',
  counts: { leads: 2, campaigns: 1 },
  mailboxEmails: ['support@tejotime.com', 'a@x.io'],
};

function body(name: string, bytes = 300_000): { file: string; data: Buffer } {
  // Not compressible, and bigger than one read chunk, so the streaming paths really stream.
  const data = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) data[i] = (i * 2654435761) >>> 24;
  const file = path.join(dir, name);
  writeFileSync(file, data);
  return { file, data };
}

describe('the .mcbk codec', () => {
  it('round-trips a plain file and reads its summary', async () => {
    const f = await import('../../src/modules/mailcrm/backup-format');
    const { file, data } = body('plain.body');
    const out = path.join(dir, 'plain.mcbk');
    const size = await f.packBackup({ manifest: MANIFEST, bodyPath: file, outPath: out, encrypt: false, hint: 'unused' });
    expect(size).toBe((await fsp.stat(out)).size);

    const head = await f.readBackupHeader(out);
    expect(head.encrypted).toBe(false);
    expect(head.hint).toBe('unused');
    expect(head.manifest).toMatchObject({ ...MANIFEST, formatVersion: 1, encrypted: false });
    expect(head.preview.mailboxEmails).toEqual(['s***t@tejotime.com', '*@x.io']);

    const back = path.join(dir, 'plain.back');
    const manifest = await f.unpackBackup(out, back);
    expect(manifest).toMatchObject(MANIFEST);
    expect((await fsp.readFile(back)).equals(data)).toBe(true);
  });

  it('round-trips an encrypted file; the summary needs no password and masks the addresses', async () => {
    const f = await import('../../src/modules/mailcrm/backup-format');
    const { file, data } = body('enc.body');
    const out = path.join(dir, 'enc.mcbk');
    await f.packBackup({ manifest: MANIFEST, bodyPath: file, outPath: out, encrypt: true, password: 'correct horse', hint: 'the horse' });
    const raw = await fsp.readFile(out);
    expect(raw.subarray(0, 10).toString('latin1')).toBe('MAILCRMBK\x01');
    expect(raw.includes(Buffer.from('support@tejotime.com'))).toBe(false);

    const head = await f.readBackupHeader(out);
    expect(head).toMatchObject({ encrypted: true, hint: 'the horse', manifest: null });
    expect(head.preview).toMatchObject({ counts: MANIFEST.counts, mailboxEmails: ['s***t@tejotime.com', '*@x.io'], encrypted: true });

    const back = path.join(dir, 'enc.back');
    await expect(f.unpackBackup(out, back)).rejects.toThrow('This backup is encrypted. Enter its password.');
    const manifest = await f.unpackBackup(out, back, '  correct horse  ');
    expect(manifest.mailboxEmails).toEqual(MANIFEST.mailboxEmails);
    expect((await fsp.readFile(back)).equals(data)).toBe(true);
  });

  it('refuses a wrong password, a changed hint, a changed byte and a cut-off file', async () => {
    const f = await import('../../src/modules/mailcrm/backup-format');
    const { file } = body('tamper.body', 70_000);
    const out = path.join(dir, 'tamper.mcbk');
    await f.packBackup({ manifest: MANIFEST, bodyPath: file, outPath: out, encrypt: true, password: 'correct horse', hint: 'hint' });
    const good = await fsp.readFile(out);
    const back = path.join(dir, 'tamper.back');

    await expect(f.unpackBackup(out, back, 'wrong horse')).rejects.toThrow('Wrong password, or the file is damaged');
    await expect(fsp.stat(back)).rejects.toThrow(); // the half-written body is gone

    const hinted = Buffer.from(good);
    hinted[15] = 'H'.charCodeAt(0); // inside the hint: additional data, so the tag fails
    await fsp.writeFile(out, hinted);
    await expect(f.unpackBackup(out, back, 'correct horse')).rejects.toThrow('Wrong password, or the file is damaged');

    const flipped = Buffer.from(good);
    flipped[flipped.length - 100] ^= 1;
    await fsp.writeFile(out, flipped);
    await expect(f.unpackBackup(out, back, 'correct horse')).rejects.toThrow('Wrong password, or the file is damaged');

    await fsp.writeFile(out, good.subarray(0, 40));
    await expect(f.readBackupHeader(out)).rejects.toThrow('The backup file is incomplete or damaged');

    await fsp.writeFile(out, Buffer.concat([Buffer.from('QUICKLYBK\x02'), good.subarray(10)]));
    await expect(f.readBackupHeader(out)).rejects.toThrow('This is not a MailCRM backup file');
  });

  it('checks the password and the hint as Quickly does', async () => {
    const f = await import('../../src/modules/mailcrm/backup-format');
    const { file } = body('rules.body', 10);
    const out = path.join(dir, 'rules.mcbk');
    await expect(f.packBackup({ manifest: {}, bodyPath: file, outPath: out, encrypt: true, password: 'short' })).rejects.toThrow(
      'The password must be at least 8 characters',
    );
    await expect(f.packBackup({ manifest: {}, bodyPath: file, outPath: out, encrypt: false, hint: 'x'.repeat(201) })).rejects.toThrow(
      'The password hint must be at most 200 characters',
    );
    expect(f.checkHint(`  ${'é'.repeat(200)}  `)).toHaveLength(200);
    expect(f.maskEmail('ab@c.d')).toBe('a***b@c.d');
    expect(f.maskEmail('nope')).toBe('***');
  });
});

describe('the backup schedule', () => {
  it('accepts five standard fields and nothing else', async () => {
    const { isValidCron, parseCron } = await import('../../src/modules/mailcrm/backup-cron');
    for (const ok of ['0 3 * * *', '*/15 * * * *', '0 0-23/6 * * mon-fri', '30 2 1,15 * *', '0 3 * jan,jul sun', '0 3 * * 7', '5/10 * * * *']) {
      expect(isValidCron(ok), ok).toBe(true);
    }
    for (const bad of ['', '0 3 * *', '0 3 * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '5-1 * * * *', 'a b c d e', '1-2-3 * * * *']) {
      expect(isValidCron(bad), bad).toBe(false);
    }
    expect(parseCron('0 3 * * 7')!.weekdays).toEqual(new Set([0]));
    expect(parseCron('*/20 1 * * *')!.minutes).toEqual([0, 20, 40]);
  });

  it('computes the next run on the owner’s clock', async () => {
    const { nextCronRun } = await import('../../src/modules/mailcrm/backup-cron');
    const tz = 'Asia/Kolkata'; // UTC+05:30
    const at = new Date('2026-12-11T00:00:00Z'); // 05:30 in Kolkata, a Friday
    expect(nextCronRun('0 3 * * *', at, tz)!.toISOString()).toBe('2026-12-11T21:30:00.000Z'); // 03:00 on the 12th
    expect(nextCronRun('45 5 * * *', at, tz)!.toISOString()).toBe('2026-12-11T00:15:00.000Z'); // 05:45 today
    expect(nextCronRun('30 5 * * *', at, tz)!.toISOString()).toBe('2026-12-12T00:00:00.000Z'); // strictly after: tomorrow
    expect(nextCronRun('0 9 * * mon', at, tz)!.toISOString()).toBe('2026-12-14T03:30:00.000Z');
    // Both day fields restricted: either matches (the 13th is a Sunday, before Monday the 14th).
    expect(nextCronRun('0 9 13 * mon', at, tz)!.toISOString()).toBe('2026-12-13T03:30:00.000Z');
    expect(nextCronRun('0 0 31 2 *', at, tz)).toBeNull();
    expect(nextCronRun('0 0 29 2 *', at, 'UTC')!.toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('the webhook header', () => {
  it('is shown masked, about a quarter at each end', async () => {
    const { maskHeader } = await import('../../src/modules/mailcrm/backup');
    expect(maskHeader('')).toBe('');
    expect(maskHeader('abcd')).toBe('****');
    expect(maskHeader('Bearer 12345678')).toBe('Bea*********678');
    expect(maskHeader('Bearer abcdefghijklmnopqrstuvwxyz')).toBe(`Bear${'*'.repeat(25)}wxyz`);
  });
});

describe('a restore in progress', () => {
  it('keeps the uploaded file 15 minutes for the admin who sent it; a new upload replaces it', async () => {
    // The staging folder is made under the OS temp folder when the module loads: point that here.
    process.env.TMPDIR = dir;
    process.env.TMP = dir;
    process.env.TEMP = dir;
    vi.resetModules();
    const f = await import('../../src/modules/mailcrm/backup-format');
    const b = await import('../../src/modules/mailcrm/backup');
    b.resetBackupState();
    const { file } = body('stage.body', 1000);
    const out = path.join(dir, 'stage.mcbk');
    await f.packBackup({ manifest: MANIFEST, bodyPath: file, outPath: out, encrypt: true, password: 'correct horse', hint: 'h' });

    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const first = await b.stageBackup('admin-1', createReadStream(out));
      expect(first).toMatchObject({ passwordRequired: true, hint: 'h', expiresInSeconds: 900 });
      await expect(b.checkRestore('admin-2', first.uploadToken, 'correct horse')).rejects.toThrow('That upload has expired');

      const staged = await b.stageBackup('admin-1', createReadStream(out));
      await expect(b.checkRestore('admin-1', first.uploadToken, 'correct horse')).rejects.toThrow('That upload has expired');

      // At 15 minutes the file is still there, so the wrong password is what is refused…
      now.mockReturnValue(t0 + b.STAGE_TTL_MS);
      await expect(b.checkRestore('admin-1', staged.uploadToken, 'wrong horse')).rejects.toThrow('Wrong password, or the file is damaged');
      // …and a millisecond later it is gone, whatever the password.
      now.mockReturnValue(t0 + b.STAGE_TTL_MS + 1);
      await expect(b.checkRestore('admin-1', staged.uploadToken, 'correct horse')).rejects.toThrow('That upload has expired');
    } finally {
      now.mockRestore();
      b.resetBackupState();
    }
  });
});
