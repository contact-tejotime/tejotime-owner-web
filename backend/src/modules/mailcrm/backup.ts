import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createGzip } from 'node:zlib';
import type { PoolClient } from 'pg';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { many, pool, transaction } from '../../db/pool';
import { seal, unseal } from '../../domain/customer-data';
import { AppError, Errors } from '../../domain/errors';
import { deleteObject, getObjectStream, listObjects, putObjectFile } from '../../integrations/storage';
import { isSafeFetchError, safePost } from '../../lib/safe-fetch';
import { resetApiKeyState } from './api-keys';
import { isValidCron, nextCronRun } from './backup-cron';
import {
  type BackupHeader,
  type BackupManifest,
  BackupFormatError,
  checkHint,
  checkPassword,
  packBackup,
  readBackupHeader,
  unpackBackup,
} from './backup-format';
import { syncEnvMailboxes } from './env-mailboxes';
import { emitMailcrmEvent } from './events';
import { appVersion, clearHealthCache } from './health.service';
import { enqueueJob, registerJob } from './jobs';
import { onMailcrmLifecycle } from './lifecycle';
import { clearProviderCache } from './mx';
import { checkTargetAtSave } from './outbound';
import { holdQueueLock } from './queue/lock';
import { requestGlobalRecalc } from './queue/requests';
import { SETTING, clearSettingsCache, getSettingObject, setSetting } from './settings.service';
import { clearWebhookCache, webhookUrlProblem } from './webhooks';

/**
 * MailCRM backups (docs/mailcrm.md §Backups), Quickly's Settings → Backup & restore
 * (app/routers/backup.py, backup_schedule.py, backup_restore_staging.py), for a database MailCRM
 * shares with the rest of TejoTime:
 *
 *  - Quickly ran pg_dump over its own database. Ours holds every other module too, so a backup is
 *    MailCRM's own tables only (`mailcrm_*`), written as gzip'd JSON lines from one REPEATABLE READ
 *    snapshot, and a restore replaces exactly those tables. The job queue and CSV files waiting to be
 *    imported are left out; queued jobs are dropped by a restore and the queue is rebuilt.
 *  - The file is backup-format.ts: optionally AES-256-GCM with a password and a plain-text hint.
 *  - "Save on the server disk" becomes copies kept in the private storage bucket (a container's disk
 *    does not survive a deploy), newest 10. A webhook gets the file as multipart field `file`.
 *  - The schedule is a cron expression on the owner's clock; when it fires it queues a `backup_run`
 *    job, so two processes never make the same backup twice.
 *  - A restore is three steps: upload (summary readable without the password), check (decrypts,
 *    validates every line, gives a confirmation token valid 15 minutes) and execute (claims the token
 *    once, then truncates and reloads MailCRM's tables in one transaction).
 */

export const BACKUP_PREFIX = 'mailcrm/backups/';
export const KEEP_COPIES = 10;
export const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;
export const STAGE_TTL_MS = 15 * 60_000;
const WEBHOOK_TIMEOUT_MS = 120_000;
const FETCH_ROWS = 250;
const INSERT_ROWS = 500;
const INSERT_BYTES = 4_000_000;
const MAX_LINE_CHARS = 64 * 1024 * 1024;
/** Not data: the job queue (rebuilt after a restore) and CSV files waiting to be imported. */
const NOT_BACKED_UP = new Set(['mailcrm_job', 'mailcrm_import_file']);
/** This deployment's backup settings, which a restore leaves as they are. */
const KEEP_ON_RESTORE = [SETTING.backup];
const COPY_NAME = /^mailcrm-backup-\d{8}T\d{6}Z(?:-[a-z0-9]{4})?\.mcbk$/;
/** The counts a summary shows, backup against now. */
const HEADLINE: Record<string, string> = {
  leads: 'mailcrm_lead',
  campaigns: 'mailcrm_campaign',
  mailboxes: 'mailcrm_mailbox',
  enrollments: 'mailcrm_campaign_lead',
  emailsSent: 'mailcrm_email_log',
  replies: 'mailcrm_lead_reply',
  messages: 'mailcrm_message',
  webhooks: 'mailcrm_webhook',
};

const devMode = () => env.MAILCRM_MODE === 'development';
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const token = () => randomBytes(24).toString('base64url');
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

// ---- Settings --------------------------------------------------------------------------------------

export interface BackupRun {
  at: string;
  trigger: 'manual' | 'schedule';
  ok: boolean;
  sizeBytes: number | null;
  encrypted: boolean;
  copy: string | null;
  copyError: string | null;
  webhookOk: boolean | null;
  webhookError: string | null;
  error: string | null;
  durationMs: number;
}

interface StoredConfig {
  scheduleEnabled: boolean;
  cron: string;
  keepCopies: boolean;
  sendWebhook: boolean;
  webhookUrl: string;
  /** Sealed. */
  webhookAuth: string | null;
  encrypt: boolean;
  /** Sealed. */
  password: string | null;
  hint: string;
  lastRun: BackupRun | null;
}

const DEFAULTS: StoredConfig = {
  scheduleEnabled: false,
  cron: '0 3 * * *',
  keepCopies: true,
  sendWebhook: false,
  webhookUrl: '',
  webhookAuth: null,
  encrypt: false,
  password: null,
  hint: '',
  lastRun: null,
};

const getConfig = () => getSettingObject<StoredConfig>(SETTING.backup, DEFAULTS);

function unsealed(v: string | null): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    logger.warn('A MailCRM backup secret could not be unsealed (ENCRYPTION_DATA_KEY changed?); save it again');
    return '';
  }
}

/** Quickly's _mask_header: about a quarter shown at each end (at most 4 characters). */
export function maskHeader(val: string): string {
  if (!val) return '';
  const n = val.length;
  if (n <= 4) return '*'.repeat(n);
  const reveal = Math.min(4, Math.max(1, Math.floor(n / 4)));
  return val.slice(0, reveal) + '*'.repeat(n - reveal * 2) + val.slice(-reveal);
}

export async function backupConfigDto() {
  const c = await getConfig();
  const valid = isValidCron(c.cron);
  const auth = unsealed(c.webhookAuth);
  return {
    scheduleEnabled: c.scheduleEnabled,
    cron: c.cron,
    cronValid: valid,
    timezone: env.DEFAULT_TIMEZONE,
    nextRunAt:
      c.scheduleEnabled && valid && (c.keepCopies || c.sendWebhook)
        ? (nextCronRun(c.cron, new Date(), env.DEFAULT_TIMEZONE)?.toISOString() ?? null)
        : null,
    keepCopies: c.keepCopies,
    keepCount: KEEP_COPIES,
    sendWebhook: c.sendWebhook,
    webhookUrl: c.webhookUrl,
    webhookAuthConfigured: Boolean(auth),
    webhookAuthMasked: maskHeader(auth),
    encrypt: c.encrypt,
    encryptionConfigured: Boolean(unsealed(c.password)),
    hint: c.hint,
    lastRun: c.lastRun,
    running: building !== null,
  };
}

export interface BackupConfigInput {
  scheduleEnabled: boolean;
  cron: string;
  keepCopies: boolean;
  sendWebhook: boolean;
  webhookUrl: string;
  /** Blank keeps the saved one while the webhook stays on. */
  webhookAuthHeader: string;
}

export async function saveBackupConfig(input: BackupConfigInput) {
  const cron = input.cron.trim();
  if (input.scheduleEnabled && !isValidCron(cron)) {
    const message = 'The schedule must be five cron fields: minute hour day-of-month month day-of-week';
    throw Errors.validation(message, [{ field: 'cron', message }]);
  }
  const url = input.webhookUrl.trim();
  if (input.sendWebhook) {
    if (!url) throw Errors.validation('Enter the webhook URL, or turn "Send to a webhook" off', [{ field: 'webhookUrl', message: 'required' }]);
    const problem = webhookUrlProblem(url) ?? (await checkTargetAtSave(url, { allowLoopback: devMode() }));
    if (problem) throw Errors.validation(`Invalid webhook URL: ${problem}`, [{ field: 'webhookUrl', message: problem }]);
  }
  if (input.scheduleEnabled && !input.keepCopies && !input.sendWebhook) {
    throw Errors.validation('Choose where scheduled backups go: keep copies here, send them to a webhook, or both');
  }
  const header = input.webhookAuthHeader.trim();
  if (/[\r\n]/.test(header)) throw Errors.validation('The authorization header must be one line', [{ field: 'webhookAuthHeader', message: 'one line' }]);

  const prev = await getConfig();
  await setSetting(SETTING.backup, {
    ...prev,
    scheduleEnabled: input.scheduleEnabled,
    cron,
    keepCopies: input.keepCopies,
    sendWebhook: input.sendWebhook,
    webhookUrl: url,
    // Quickly: turning the webhook off forgets its header; a blank one keeps the saved header.
    webhookAuth: !input.sendWebhook ? null : header ? seal(header) : prev.webhookAuth,
  } satisfies StoredConfig);
  await syncBackupSchedule();
  return backupConfigDto();
}

export interface BackupEncryptionInput {
  encrypt: boolean;
  /** Blank keeps the saved one. */
  password: string;
  hint: string;
}

export async function saveBackupEncryption(input: BackupEncryptionInput) {
  const prev = await getConfig();
  const newPw = input.password.trim();
  let hintIn: string;
  try {
    if (newPw) checkPassword(newPw);
    hintIn = checkHint(input.hint);
  } catch (err) {
    throw formatError(err);
  }
  const password = newPw ? seal(newPw) : prev.password;
  // Quickly's rule: a new password takes the hint given with it (even blank); otherwise a hint given
  // replaces the saved one and a blank one keeps it.
  const hint = newPw ? hintIn : hintIn || prev.hint;
  if (input.encrypt && !unsealed(password)) {
    throw Errors.validation('Encrypt automatic backups is on but no password is set. Enter a password or turn encryption off.');
  }
  await setSetting(SETTING.backup, { ...prev, encrypt: input.encrypt, password, hint } satisfies StoredConfig);
  const c = await getConfig();
  return { ok: true, encrypt: c.encrypt, encryptionConfigured: Boolean(unsealed(c.password)), hint: c.hint };
}

async function recordRun(run: BackupRun): Promise<void> {
  const cur = await getConfig();
  await setSetting(SETTING.backup, { ...cur, lastRun: run } satisfies StoredConfig);
}

function formatError(err: unknown): unknown {
  return err instanceof BackupFormatError ? Errors.validation(err.message) : err;
}

/** A database error inside the restore transaction: rolled back, so nothing changed. */
function restoreError(err: unknown): unknown {
  if (err instanceof AppError || err instanceof BackupFormatError) return formatError(err);
  const pg = err as { code?: unknown; severity?: unknown; message?: string };
  if (typeof pg.code === 'string' && /^[0-9A-Z]{5}$/.test(pg.code) && pg.severity) {
    return new AppError(400, 'RESTORE_FAILED', `The restore failed and nothing was changed: ${pg.message ?? pg.code}`);
  }
  return err;
}

// ---- Which tables, in which order ------------------------------------------------------------------

interface ExternalFk {
  columns: string[];
  refTable: string;
  refColumns: string[];
  notNull: boolean;
}

interface TablePlan {
  name: string;
  columns: string[];
  /** Columns filled from a sequence (bigserial ids), set past their maximum after a restore. */
  serial: string[];
  /** Foreign keys to tables outside the backup (admins): rows whose admin is gone are dropped. */
  external: ExternalFk[];
  /** Backed-up tables this one references. */
  parents: string[];
}

type Queryable = Pick<PoolClient, 'query'>;

/** Every MailCRM table a backup holds, parents before children, plus the ones it leaves out. */
async function tablePlans(q: Queryable): Promise<{ plans: TablePlan[]; others: string[] }> {
  const tables = (
    await q.query<{ name: string }>(
      `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema() and c.relkind in ('r', 'p') and c.relname like 'mailcrm\\_%'`,
    )
  ).rows.map((r) => r.name);
  const cols = (
    await q.query<{ table_name: string; column_name: string; nullable: boolean; serial: boolean }>(
      `select table_name, column_name, is_nullable = 'YES' as nullable,
              coalesce(column_default like 'nextval(%', false) as serial
         from information_schema.columns
        where table_schema = current_schema() and table_name like 'mailcrm\\_%'
        order by table_name, ordinal_position`,
    )
  ).rows;
  const fks = (
    await q.query<{ child: string; parent: string; cols: string[]; refcols: string[] }>(
      `select cl.relname as child, pl.relname as parent,
              (select array_agg(a.attname::text order by k.i) from unnest(c.conkey) with ordinality k(n, i)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n) as cols,
              (select array_agg(a.attname::text order by k.i) from unnest(c.confkey) with ordinality k(n, i)
                 join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n) as refcols
         from pg_constraint c
         join pg_class cl on cl.oid = c.conrelid
         join pg_class pl on pl.oid = c.confrelid
         join pg_namespace n on n.oid = cl.relnamespace
        where c.contype = 'f' and n.nspname = current_schema() and cl.relname like 'mailcrm\\_%'`,
    )
  ).rows;

  const inBackup = new Set(tables.filter((t) => !NOT_BACKED_UP.has(t)));
  const plans = new Map<string, TablePlan>();
  for (const name of inBackup) plans.set(name, { name, columns: [], serial: [], external: [], parents: [] });
  const nullable = new Map<string, boolean>();
  for (const c of cols) {
    const p = plans.get(c.table_name);
    nullable.set(`${c.table_name}.${c.column_name}`, c.nullable);
    if (!p) continue;
    p.columns.push(c.column_name);
    if (c.serial) p.serial.push(c.column_name);
  }
  for (const fk of fks) {
    const p = plans.get(fk.child);
    if (!p) continue;
    if (inBackup.has(fk.parent)) {
      if (fk.parent !== fk.child && !p.parents.includes(fk.parent)) p.parents.push(fk.parent);
    } else {
      p.external.push({
        columns: fk.cols,
        refTable: fk.parent,
        refColumns: fk.refcols,
        notNull: fk.cols.every((c) => nullable.get(`${fk.child}.${c}`) === false),
      });
    }
  }
  // Kahn's order, alphabetical within a level so two backups of the same data are byte-identical.
  const ordered: TablePlan[] = [];
  const done = new Set<string>();
  let pending = [...plans.values()].sort((a, b) => a.name.localeCompare(b.name));
  while (pending.length) {
    const ready = pending.filter((p) => p.parents.every((x) => done.has(x)));
    if (!ready.length) throw new Error(`MailCRM tables reference each other in a cycle: ${pending.map((p) => p.name).join(', ')}`);
    for (const p of ready) {
      ordered.push(p);
      done.add(p.name);
    }
    pending = pending.filter((p) => !done.has(p.name));
  }
  return { plans: ordered, others: tables.filter((t) => NOT_BACKED_UP.has(t)) };
}

// ---- Making a backup -------------------------------------------------------------------------------

function headline(tables: { name: string; rows: number }[]): Record<string, number> {
  const rows = new Map(tables.map((t) => [t.name, t.rows]));
  return Object.fromEntries(Object.entries(HEADLINE).map(([k, t]) => [k, rows.get(t) ?? 0]));
}

/** Writes every MailCRM table to `bodyPath` (gzip of JSON lines) and returns the manifest. */
export async function dumpMailcrm(bodyPath: string): Promise<BackupManifest> {
  const gzip = createGzip({ level: 6 });
  let failed: Error | null = null;
  const done = pipeline(gzip, createWriteStream(bodyPath)).catch((err: Error) => {
    failed = err;
    throw err;
  });
  done.catch(() => undefined);
  const write = async (s: string): Promise<void> => {
    if (failed) throw failed;
    if (gzip.write(s)) return;
    await new Promise<void>((resolve, reject) => {
      const off = () => {
        gzip.off('drain', onDrain);
        gzip.off('error', onError);
        gzip.off('close', onClose);
      };
      const onDrain = () => (off(), resolve());
      const onError = (e: Error) => (off(), reject(e));
      const onClose = () => (off(), reject(failed ?? new Error('The backup file was closed')));
      gzip.once('drain', onDrain);
      gzip.once('error', onError);
      gzip.once('close', onClose);
    });
  };

  try {
    const manifest = await transaction(async (client) => {
      await client.query('set transaction isolation level repeatable read, read only');
      const { plans } = await tablePlans(client);
      const tables: { name: string; rows: number }[] = [];
      for (const t of plans) {
        const count = Number((await client.query<{ n: string }>(`select count(*) as n from ${ident(t.name)}`)).rows[0]!.n);
        await write(JSON.stringify({ t: { name: t.name, columns: t.columns, rows: count } }) + '\n');
        await client.query(`declare mailcrm_dump no scroll cursor for select row_to_json(x)::text as j from ${ident(t.name)} x`);
        let n = 0;
        for (;;) {
          const { rows } = await client.query<{ j: string }>(`fetch ${FETCH_ROWS} from mailcrm_dump`);
          for (const r of rows) await write(`{"r":${r.j}}\n`);
          n += rows.length;
          if (rows.length < FETCH_ROWS) break;
        }
        await client.query('close mailcrm_dump');
        if (n !== count) throw new Error(`MailCRM backup read ${n} rows from ${t.name}, expected ${count}`);
        tables.push({ name: t.name, rows: n });
      }
      const total = tables.reduce((s, t) => s + t.rows, 0);
      await write(JSON.stringify({ e: { tables: tables.length, rows: total } }) + '\n');
      const mailboxes = (await client.query<{ email: string }>(`select email from mailcrm_mailbox order by email`)).rows;
      const schema = (await client.query<{ filename: string }>(`select filename from schema_migrations order by filename desc limit 1`)).rows[0];
      return {
        appVersion: appVersion(),
        schema: schema?.filename ?? null,
        backedUpAt: new Date().toISOString(),
        counts: headline(tables),
        tables,
        rows: total,
        mailboxEmails: mailboxes.map((m) => m.email),
      } satisfies BackupManifest;
    });
    gzip.end();
    await done;
    return manifest;
  } catch (err) {
    gzip.destroy();
    await done.catch(() => undefined);
    await fsp.rm(bodyPath, { force: true });
    throw err;
  }
}

/** The same summary for the data MailCRM holds right now, to set beside a backup's. */
export async function currentSummary() {
  const select = Object.entries(HEADLINE)
    .map(([k, t]) => `(select count(*) from ${ident(t)}) as ${ident(k)}`)
    .join(', ');
  const [row] = await many<Record<string, string>>(`select ${select}`);
  const mailboxes = await many<{ email: string }>(`select email from mailcrm_mailbox order by email`);
  const schema = await many<{ filename: string }>(`select filename from schema_migrations order by filename desc limit 1`);
  return {
    appVersion: appVersion(),
    schema: schema[0]?.filename ?? null,
    counts: Object.fromEntries(Object.keys(HEADLINE).map((k) => [k, Number(row?.[k] ?? 0)])),
    mailboxEmails: mailboxes.map((m) => m.email),
  };
}

interface BuiltFile {
  path: string;
  name: string;
  size: number;
  manifest: BackupManifest;
}

async function buildFile(dir: string, opts: { encrypt: boolean; password: string; hint: string }): Promise<BuiltFile> {
  const body = path.join(dir, 'body.jsonl.gz');
  const manifest = await dumpMailcrm(body);
  const name = `mailcrm-backup-${stamp()}.mcbk`;
  const out = path.join(dir, name);
  try {
    const size = await packBackup({ manifest, bodyPath: body, outPath: out, encrypt: opts.encrypt, password: opts.password, hint: opts.hint });
    return { path: out, name, size, manifest };
  } finally {
    await fsp.rm(body, { force: true });
  }
}

/** One backup at a time per process: each reads every MailCRM table. */
let building: Promise<unknown> | null = null;

async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (building) throw Errors.conflict('BACKUP_RUNNING', 'A backup is being made right now. Try again when it has finished.');
  const p = fn();
  building = p;
  try {
    return await p;
  } finally {
    building = null;
  }
}

export interface DownloadInput {
  encrypt: boolean;
  password: string;
  hint: string;
  useSavedEncryption: boolean;
}

/** Builds a backup for the browser; the caller streams it and then calls `cleanup`. */
export async function buildDownload(input: DownloadInput): Promise<BuiltFile & { cleanup: () => Promise<void> }> {
  const cfg = await getConfig();
  let opts: { encrypt: boolean; password: string; hint: string };
  try {
    if (input.useSavedEncryption) {
      const pw = unsealed(cfg.password);
      if (!pw) throw Errors.validation('No saved backup password. Save one under "Encryption for automatic backups" first.');
      opts = { encrypt: true, password: pw, hint: cfg.hint };
    } else if (input.encrypt) {
      opts = { encrypt: true, password: checkPassword(input.password), hint: checkHint(input.hint) };
    } else {
      opts = { encrypt: false, password: '', hint: checkHint(input.hint) };
    }
  } catch (err) {
    throw formatError(err);
  }
  return exclusive(async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mailcrm-backup-'));
    try {
      const file = await buildFile(dir, opts);
      return { ...file, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true });
      throw formatError(err);
    }
  });
}

/** "Run backup now" and the schedule: make one and send it wherever the settings say. */
export async function runBackup(trigger: BackupRun['trigger']): Promise<BackupRun> {
  const cfg = await getConfig();
  if (!cfg.keepCopies && !cfg.sendWebhook) {
    throw Errors.validation('There is nowhere to send this backup. Turn on "Keep copies" or "Send to a webhook" and save, or use Download.');
  }
  if (cfg.sendWebhook) {
    const problem = webhookUrlProblem(cfg.webhookUrl);
    if (problem) throw Errors.validation(`Backup webhook URL rejected: ${problem}`);
  }
  return exclusive(() => makeAndDeliver(cfg, trigger));
}

async function makeAndDeliver(cfg: StoredConfig, trigger: BackupRun['trigger']): Promise<BackupRun> {
  const started = Date.now();
  const run: BackupRun = {
    at: new Date().toISOString(),
    trigger,
    ok: false,
    sizeBytes: null,
    encrypted: false,
    copy: null,
    copyError: null,
    webhookOk: null,
    webhookError: null,
    error: null,
    durationMs: 0,
  };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mailcrm-backup-'));
  try {
    // Quickly: encrypted when encryption is on AND a password is saved.
    const password = cfg.encrypt ? unsealed(cfg.password) : '';
    const file = await buildFile(dir, { encrypt: Boolean(password), password, hint: cfg.hint });
    run.sizeBytes = file.size;
    run.encrypted = Boolean(password);
    if (cfg.keepCopies) {
      try {
        run.copy = await storeCopy(file.path, file.size);
      } catch (err) {
        logger.error({ err }, 'MailCRM backup copy could not be stored');
        run.copyError = 'The copy could not be saved to storage';
      }
    }
    if (cfg.sendWebhook && cfg.webhookUrl) {
      try {
        await postToWebhook(cfg, file);
        run.webhookOk = true;
      } catch (err) {
        run.webhookOk = false;
        run.webhookError = isSafeFetchError(err) || err instanceof Error ? err.message : 'The webhook could not be reached';
      }
    }
    run.ok = (!cfg.keepCopies || run.copy !== null) && (!cfg.sendWebhook || run.webhookOk === true);
  } catch (err) {
    logger.error({ err }, 'MailCRM backup failed');
    run.error = err instanceof AppError || err instanceof BackupFormatError ? err.message : 'The backup could not be made';
  } finally {
    run.durationMs = Date.now() - started;
    await fsp.rm(dir, { recursive: true, force: true });
  }
  await recordRun(run).catch((err) => logger.warn({ err }, 'MailCRM could not record the backup run'));
  if (!run.ok && trigger === 'schedule') {
    await emitMailcrmEvent('feature.error', {
      feature: 'backup',
      label: 'Backups',
      error: run.error ?? run.copyError ?? run.webhookError ?? 'The scheduled backup failed',
    });
  }
  return run;
}

/** Quickly's backup webhook: one multipart POST, field `file`, through the same address checks as every webhook. */
async function postToWebhook(cfg: StoredConfig, file: BuiltFile): Promise<void> {
  const boundary = `----mailcrm-backup-${randomBytes(12).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const headers: Record<string, string> = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'user-agent': 'TejoTime-MailCRM-Backup/1',
  };
  const auth = unsealed(cfg.webhookAuth);
  if (auth) headers.authorization = auth;
  const res = await safePost(
    cfg.webhookUrl,
    {
      length: head.length + file.size + tail.length,
      open: () =>
        Readable.from(
          (async function* () {
            yield head;
            yield* createReadStream(file.path);
            yield tail;
          })(),
        ),
    },
    { headers, timeoutMs: WEBHOOK_TIMEOUT_MS, maxBytes: 64_000, allowLoopback: devMode() },
  );
  if (res.status < 200 || res.status >= 300) throw new Error(`The webhook answered HTTP ${res.status}`);
}

// ---- Copies kept in storage ------------------------------------------------------------------------

export interface BackupCopy {
  name: string;
  sizeBytes: number;
  createdAt: string | null;
}

export async function listCopies(): Promise<BackupCopy[]> {
  const objects = await listObjects(BACKUP_PREFIX);
  return objects
    .map((o) => ({ name: o.key.slice(BACKUP_PREFIX.length), sizeBytes: o.size, createdAt: o.lastModified?.toISOString() ?? null }))
    .filter((c) => COPY_NAME.test(c.name))
    .sort((a, b) => b.name.localeCompare(a.name));
}

async function storeCopy(filePath: string, size: number): Promise<string> {
  const name = `mailcrm-backup-${stamp()}-${randomBytes(3).toString('hex').slice(0, 4)}.mcbk`;
  await putObjectFile(BACKUP_PREFIX + name, 'application/octet-stream', filePath, size);
  // Newest 10, as Quickly's local folder.
  const copies = await listCopies();
  for (const old of copies.slice(KEEP_COPIES)) {
    await deleteObject(BACKUP_PREFIX + old.name).catch((err) => logger.warn({ err, name: old.name }, 'MailCRM could not prune a backup copy'));
  }
  return name;
}

function copyKey(name: string): string {
  if (!COPY_NAME.test(name)) throw Errors.notFound('That backup copy does not exist');
  return BACKUP_PREFIX + name;
}

export async function openCopy(name: string) {
  const obj = await getObjectStream(copyKey(name));
  if (!obj) throw Errors.notFound('That backup copy does not exist');
  return obj;
}

export async function deleteCopy(name: string): Promise<void> {
  const key = copyKey(name);
  const exists = (await listObjects(key, 1)).some((o) => o.key === key);
  if (!exists) throw Errors.notFound('That backup copy does not exist');
  await deleteObject(key);
}

// ---- Restore: staged files -------------------------------------------------------------------------

interface UploadStage {
  kind: 'upload';
  adminId: string;
  path: string;
  createdAt: number;
  header: BackupHeader;
}
interface RestoreStage {
  kind: 'restore';
  adminId: string;
  path: string;
  createdAt: number;
  /** The backup's table order, checked against today's foreign keys. */
  order: string[];
}
const stages = new Map<string, UploadStage | RestoreStage>();
const STAGE_ROOT = path.join(os.tmpdir(), 'mailcrm-restore');
let stageDir: string | null = null;
let restoring = false;

async function stageDirectory(): Promise<string> {
  if (!stageDir) {
    await fsp.mkdir(STAGE_ROOT, { recursive: true });
    stageDir = await fsp.mkdtemp(path.join(STAGE_ROOT, 'p-'));
  }
  return stageDir;
}

function dropStage(key: string): void {
  const st = stages.get(key);
  stages.delete(key);
  if (st) void fsp.rm(st.path, { force: true });
}

/** Expired stages, and (on start) folders an earlier process left behind. */
export function purgeStages(now = Date.now()): void {
  for (const [key, st] of stages) if (now - st.createdAt > STAGE_TTL_MS) dropStage(key);
}

async function sweepOldStageFolders(): Promise<void> {
  const entries = await fsp.readdir(STAGE_ROOT, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(STAGE_ROOT, e.name);
    if (p === stageDir) continue;
    const st = await fsp.stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > STAGE_TTL_MS * 4) await fsp.rm(p, { recursive: true, force: true });
  }
}

function liveStage<K extends 'upload' | 'restore'>(key: string, kind: K, adminId: string) {
  const st = stages.get(key);
  if (!st || st.kind !== kind || st.adminId !== adminId) return null;
  if (Date.now() - st.createdAt > STAGE_TTL_MS) {
    dropStage(key);
    return null;
  }
  return st as Extract<UploadStage | RestoreStage, { kind: K }>;
}

async function spool(source: NodeJS.ReadableStream, dest: string): Promise<number> {
  let size = 0;
  await pipeline(
    source,
    async function* (src: AsyncIterable<string | Buffer>) {
      for await (const piece of src) {
        const chunk = typeof piece === 'string' ? Buffer.from(piece) : piece;
        size += chunk.length;
        if (size > MAX_BACKUP_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'That file is larger than 1 GB');
        yield chunk;
      }
    },
    createWriteStream(dest),
  );
  return size;
}

/**
 * Step 1: keep the uploaded file (or a stored copy) for 15 minutes and read its summary, which needs
 * no password. An owner has one restore in progress: a new upload replaces the earlier one.
 */
export async function stageBackup(adminId: string, source: NodeJS.ReadableStream) {
  purgeStages();
  for (const [key, st] of stages) if (st.adminId === adminId) dropStage(key);
  const file = path.join(await stageDirectory(), `${token()}.mcbk`);
  let header: BackupHeader;
  try {
    const size = await spool(source, file);
    if (size < 32) throw Errors.validation('Invalid or empty backup file');
    header = await readBackupHeader(file);
  } catch (err) {
    await fsp.rm(file, { force: true });
    if (err instanceof AppError || err instanceof BackupFormatError) throw formatError(err);
    logger.warn({ err }, 'MailCRM backup upload did not finish');
    throw Errors.validation('The upload did not finish. Choose the file and try again.');
  }
  const uploadToken = token();
  stages.set(uploadToken, { kind: 'upload', adminId, path: file, createdAt: Date.now(), header });
  return {
    uploadToken,
    expiresInSeconds: STAGE_TTL_MS / 1000,
    encrypted: header.encrypted,
    passwordRequired: header.encrypted,
    hint: header.hint,
    sizeBytes: header.size,
    backup: header.preview,
    current: await currentSummary(),
  };
}

export async function stageCopy(adminId: string, name: string) {
  const obj = await openCopy(name);
  return stageBackup(adminId, obj.stream);
}

/**
 * Step 2: decrypt (when encrypted) and read every line, so a damaged file or a wrong password is
 * found before anything is deleted. Answers with the confirmation token for step 3.
 */
export async function checkRestore(adminId: string, uploadToken: string, password: string) {
  const st = liveStage(uploadToken, 'upload', adminId);
  if (!st) throw Errors.validation('That upload has expired. Choose the backup file again.');
  const body = path.join(await stageDirectory(), `${token()}.body`);
  let manifest: BackupManifest;
  let found: { tables: { name: string; rows: number }[]; rows: number };
  try {
    manifest = await unpackBackup(st.path, body, password);
    const { plans } = await tablePlans(pool as unknown as Queryable);
    found = await inspectBody(body, plans);
  } catch (err) {
    await fsp.rm(body, { force: true });
    throw formatError(err);
  }
  for (const [key, other] of stages) if (other.kind === 'restore' && other.adminId === adminId) dropStage(key);
  const restoreToken = token();
  stages.set(restoreToken, { kind: 'restore', adminId, path: body, createdAt: Date.now(), order: found.tables.map((t) => t.name) });
  return {
    restoreToken,
    expiresInSeconds: STAGE_TTL_MS / 1000,
    hint: st.header.hint,
    backup: manifest,
    tables: found.tables,
    current: await currentSummary(),
  };
}

/** Step 3: claim the token (once) and replace MailCRM's data with the backup's. */
export async function executeRestore(adminId: string, restoreToken: string) {
  if (restoring) throw Errors.conflict('RESTORE_RUNNING', 'A restore is already running.');
  const st = liveStage(restoreToken, 'restore', adminId);
  if (!st) throw Errors.validation('Invalid or expired restore confirmation. Check the backup again.');
  stages.delete(restoreToken);
  restoring = true;
  try {
    const result = await restoreMailcrm(st.path, st.order);
    logger.warn({ adminId, rows: result.rows }, 'MailCRM data restored from a backup');
    return { ok: true, detail: 'MailCRM data restored. The sending queue is being rebuilt.', ...result };
  } catch (err) {
    throw restoreError(err);
  } finally {
    restoring = false;
    await fsp.rm(st.path, { force: true });
    for (const [key, other] of stages) if (other.adminId === adminId) dropStage(key);
  }
}

// ---- Reading and loading a body --------------------------------------------------------------------

type BodyLine =
  | { kind: 't'; name: string; columns: string[]; rows: number }
  | { kind: 'r'; raw: string }
  | { kind: 'e'; tables: number; rows: number };

const broken = (what?: string) => new BackupFormatError(what ? `The backup file is damaged (${what})` : 'The backup file is incomplete or damaged');

async function* lines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of source) {
    rest += decoder.write(chunk);
    let start = 0;
    let i: number;
    while ((i = rest.indexOf('\n', start)) >= 0) {
      yield rest.slice(start, i);
      start = i + 1;
    }
    rest = rest.slice(start);
    if (rest.length > MAX_LINE_CHARS) throw broken('a line is too long');
  }
  rest += decoder.end();
  if (rest) yield rest;
}

async function* readBody(bodyPath: string): AsyncGenerator<BodyLine> {
  const gunzip = createGunzip();
  const feeding = pipeline(createReadStream(bodyPath), gunzip);
  feeding.catch(() => undefined);
  try {
    for await (const line of lines(gunzip)) {
      if (!line) continue;
      if (line.startsWith('{"r":')) {
        if (!line.endsWith('}')) throw broken();
        yield { kind: 'r', raw: line.slice(5, -1) };
        continue;
      }
      let v: { t?: { name?: unknown; columns?: unknown; rows?: unknown }; e?: { tables?: unknown; rows?: unknown } };
      try {
        v = JSON.parse(line);
      } catch {
        throw broken();
      }
      if (v?.t && typeof v.t.name === 'string' && Array.isArray(v.t.columns) && v.t.columns.every((c) => typeof c === 'string') && Number.isInteger(v.t.rows)) {
        yield { kind: 't', name: v.t.name, columns: v.t.columns as string[], rows: v.t.rows as number };
      } else if (v?.e && Number.isInteger(v.e.tables) && Number.isInteger(v.e.rows)) {
        yield { kind: 'e', tables: v.e.tables as number, rows: v.e.rows as number };
      } else {
        throw broken();
      }
    }
  } catch (err) {
    if (err instanceof BackupFormatError) throw err;
    throw broken();
  } finally {
    gunzip.destroy();
  }
}

/** Every line read and checked: tables known, counts as declared, the end marker present. */
async function inspectBody(bodyPath: string, plans: TablePlan[]) {
  const known = new Set(plans.map((p) => p.name));
  const tables: { name: string; rows: number; found: number }[] = [];
  let cur: (typeof tables)[number] | null = null;
  let total = 0;
  let ended = false;
  for await (const l of readBody(bodyPath)) {
    if (ended) throw broken('data after the end');
    if (l.kind === 't') {
      if (cur && cur.found !== cur.rows) throw broken(`${cur.name} is incomplete`);
      if (!known.has(l.name)) {
        throw new BackupFormatError(`This backup holds a table this version of MailCRM does not have (${l.name}). It was made by a newer version.`);
      }
      if (tables.some((t) => t.name === l.name)) throw broken(`${l.name} appears twice`);
      cur = { name: l.name, rows: l.rows, found: 0 };
      tables.push(cur);
    } else if (l.kind === 'r') {
      if (!cur) throw broken();
      let row: unknown;
      try {
        row = JSON.parse(l.raw);
      } catch {
        throw broken(`a row of ${cur.name}`);
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw broken(`a row of ${cur.name}`);
      cur.found++;
      total++;
    } else {
      if (cur && cur.found !== cur.rows) throw broken(`${cur.name} is incomplete`);
      if (l.tables !== tables.length || l.rows !== total) throw broken('the totals do not match');
      ended = true;
    }
  }
  if (!ended) throw broken();
  return { tables: tables.map(({ name, rows }) => ({ name, rows })), rows: total };
}

function insertSql(plan: TablePlan, cols: string[]): string {
  const present = new Set(cols);
  const exprs = cols.map((c) => {
    const fk = plan.external.find((f) => f.columns.length === 1 && f.columns[0] === c && !f.notNull);
    if (!fk) return `r.${ident(c)}`;
    // A nullable link to someone no longer here (an admin who was removed) becomes empty.
    return `case when r.${ident(c)} is null or exists (select 1 from ${ident(fk.refTable)} p where p.${ident(fk.refColumns[0]!)} = r.${ident(c)}) then r.${ident(c)} end`;
  });
  // A required one drops the row: their notifications, their API keys.
  const filters = plan.external
    .filter((f) => (f.notNull || f.columns.length > 1) && f.columns.every((c) => present.has(c)))
    .map((f) => `exists (select 1 from ${ident(f.refTable)} p where ${f.columns.map((c, i) => `p.${ident(f.refColumns[i]!)} = r.${ident(c)}`).join(' and ')})`);
  return (
    `insert into ${ident(plan.name)} (${cols.map(ident).join(', ')}) ` +
    `select ${exprs.join(', ')} from json_populate_recordset(null::${ident(plan.name)}, $1::json) r` +
    (filters.length ? ` where ${filters.join(' and ')}` : '')
  );
}

/**
 * Replaces MailCRM's tables with a body checked by `inspectBody`, in one transaction: either all of
 * the backup is in, or nothing changed. Columns a newer schema added take their defaults; columns
 * the schema no longer has are ignored.
 */
export async function restoreMailcrm(bodyPath: string, fileOrder: string[]) {
  const loaded = await transaction(async (client) => {
    await client.query(`set local lock_timeout = '15s'`);
    const { plans, others } = await tablePlans(client);
    const byName = new Map(plans.map((p) => [p.name, p]));
    const kept = (await client.query<{ key: string; value: unknown }>(`select key, value from mailcrm_setting where key = any($1::text[])`, [KEEP_ON_RESTORE])).rows;

    const truncate = [...plans.map((p) => p.name), ...others.filter((t) => t !== 'mailcrm_job')];
    try {
      // A running queue rebuild is waited for (under the same 15 s limit) rather than deadlocked
      // with: the truncate would want its tables while it wants ones the truncate already holds.
      await holdQueueLock(client);
      await client.query(`truncate table ${truncate.map(ident).join(', ')}`);
    } catch (err) {
      if ((err as { code?: string }).code === '55P03') {
        throw Errors.conflict('MAILCRM_BUSY', 'MailCRM is busy right now (a background task is using its data). Try the restore again in a minute.');
      }
      throw err;
    }
    // Waiting jobs point at rows that are gone; the queue is rebuilt below.
    await client.query(`delete from mailcrm_job where status = 'queued'`);

    // Rows go in parents first. A backup's order is its schema's; if today's foreign keys need
    // another order, each table is read in its own pass.
    const pos = new Map(fileOrder.map((n, i) => [n, i]));
    const inOrder = fileOrder.every((n, i) => (byName.get(n)?.parents ?? []).every((p) => !pos.has(p) || pos.get(p)! < i));
    const passes: (string | null)[] = inOrder ? [null] : plans.map((p) => p.name).filter((n) => pos.has(n));

    const counts = new Map<string, { rows: number; skipped: number }>();
    for (const only of passes) {
      let plan: TablePlan | null = null;
      let cols: string[] = [];
      let batch: string[] = [];
      let bytes = 0;
      const flush = async () => {
        if (!plan || !batch.length) return;
        const r = await client.query(insertSql(plan, cols), [`[${batch.join(',')}]`]);
        const c = counts.get(plan.name)!;
        c.rows += r.rowCount ?? 0;
        c.skipped += batch.length - (r.rowCount ?? 0);
        batch = [];
        bytes = 0;
      };
      for await (const l of readBody(bodyPath)) {
        if (l.kind === 't') {
          await flush();
          plan = only === null || l.name === only ? (byName.get(l.name) ?? null) : null;
          if (only === null && !plan) throw new BackupFormatError(`This backup holds a table this version of MailCRM does not have (${l.name})`);
          if (plan) {
            const have = new Set(plan.columns);
            cols = l.columns.filter((c) => have.has(c));
            counts.set(plan.name, { rows: 0, skipped: 0 });
          }
        } else if (l.kind === 'r') {
          if (!plan || !cols.length) continue;
          batch.push(l.raw);
          bytes += l.raw.length;
          if (batch.length >= INSERT_ROWS || bytes >= INSERT_BYTES) await flush();
        } else {
          await flush();
        }
      }
      await flush();
    }

    for (const p of plans) {
      for (const col of p.serial) {
        await client.query(
          `select setval(pg_get_serial_sequence($1, $2), coalesce((select max(${ident(col)}) from ${ident(p.name)}), 0) + 1, false)`,
          [p.name, col],
        );
      }
    }
    for (const key of KEEP_ON_RESTORE) {
      const row = kept.find((k) => k.key === key);
      if (row) {
        await client.query(
          `insert into mailcrm_setting (key, value, updated_at) values ($1, $2::jsonb, now())
           on conflict (key) do update set value = excluded.value, updated_at = now()`,
          [key, JSON.stringify(row.value)],
        );
      } else {
        await client.query(`delete from mailcrm_setting where key = $1`, [key]);
      }
    }
    return [...counts.entries()].map(([name, c]) => ({ name, ...c }));
  });

  // Everything cached about the old data goes, then the deployment's own facts are applied again.
  clearSettingsCache();
  clearWebhookCache();
  clearProviderCache();
  clearHealthCache();
  resetApiKeyState();
  await syncEnvMailboxes().catch((err) => logger.error({ err }, 'MailCRM env mailbox sync after a restore failed'));
  await requestGlobalRecalc('backup restored').catch((err) => logger.error({ err }, 'MailCRM could not queue a rebuild after a restore'));
  await syncBackupSchedule().catch(() => undefined);
  return { tables: loaded, rows: loaded.reduce((s, t) => s + t.rows, 0), skipped: loaded.reduce((s, t) => s + t.skipped, 0) };
}

// ---- The schedule ----------------------------------------------------------------------------------

let scheduleOn = false;
let timer: NodeJS.Timeout | null = null;
let purgeTimer: NodeJS.Timeout | null = null;

/** Called on start and whenever the settings change: arms one timer for the next run. */
export async function syncBackupSchedule(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!scheduleOn) return;
  const cfg = await getConfig();
  if (!cfg.scheduleEnabled || !isValidCron(cfg.cron) || (!cfg.keepCopies && !cfg.sendWebhook)) return;
  arm(cfg.cron, new Date());
}

function arm(cron: string, after: Date): void {
  const next = nextCronRun(cron, after, env.DEFAULT_TIMEZONE);
  if (!next || !scheduleOn) return;
  // Long waits are re-armed hourly, so a clock change or a long sleep never makes it late by much.
  const wait = Math.min(Math.max(next.getTime() - Date.now(), 0), 3_600_000);
  timer = setTimeout(() => {
    if (Date.now() >= next.getTime() - 500) {
      void enqueueJob('backup_run', { scheduledFor: next.toISOString() }, { dedupeKey: 'backup_run' }).catch((err) =>
        logger.warn({ err }, 'MailCRM could not queue the scheduled backup'),
      );
      arm(cron, next);
    } else {
      arm(cron, new Date());
    }
  }, wait);
  timer.unref?.();
}

registerJob(
  'backup_run',
  async () => {
    try {
      await runBackup('schedule');
    } catch (err) {
      // A backup someone started by hand is already being made; that one counts.
      if (err instanceof AppError && err.code === 'BACKUP_RUNNING') return;
      throw err;
    }
  },
  { maxAttempts: 1 },
);

onMailcrmLifecycle({
  start: async () => {
    scheduleOn = true;
    await sweepOldStageFolders();
    await syncBackupSchedule();
    purgeTimer = setInterval(() => purgeStages(), 60_000);
    purgeTimer.unref?.();
  },
  stop: () => {
    scheduleOn = false;
    if (timer) clearTimeout(timer);
    if (purgeTimer) clearInterval(purgeTimer);
    timer = null;
    purgeTimer = null;
  },
});

/** Tests. */
export function resetBackupState(): void {
  stages.clear();
  building = null;
  restoring = false;
}
