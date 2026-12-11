import { exec, many, one, transaction } from '../../db/pool';
import { logger } from '../../config/logger';

/**
 * MailCRM's durable jobs (`mailcrm_job`, docs/mailcrm.md §Background work): queue rebuilds,
 * webhook deliveries, notification e-mails, CSV imports, the queue audit, retention. A port of
 * Quickly's durable_jobs.py:
 *
 *  - A job with a `dedupeKey` exists once while queued or running (a partial unique index). Asking
 *    again while it is queued changes nothing; asking while it RUNS sets `rerun_requested`, so the
 *    change that prompted the second ask is still picked up by one more run.
 *  - A worker claims with `for update skip locked` and holds a 90 s lease, renewed every 20 s while
 *    the handler runs. A lease that ran out (the process died) is claimed again.
 *  - Failures retry after 30·2^min(n−1, 8) s up to `max_attempts`; the error is kept as
 *    "Class: message" (4000 characters).
 *  - Queue rebuilds (`recalculate%`) are claimed before anything else.
 *  - Finished jobs are kept 7 days for the Health page, then pruned.
 *
 * Delivery is at-least-once: a handler that finished just before the process died runs again, so
 * every handler is written to be safe to repeat.
 */

export interface JobRow {
  id: string;
  kind: string;
  dedupe_key: string | null;
  payload: Record<string, unknown>;
  status: 'queued' | 'running' | 'completed' | 'failed';
  attempts: number;
  max_attempts: number;
  run_at: Date;
  rerun_requested: boolean;
  last_error: string | null;
}

export type JobHandler = (payload: any, job: JobRow) => Promise<void>;

interface Registration {
  handler: JobHandler;
  maxAttempts: number;
}

const LEASE_SECONDS = 90;
const HEARTBEAT_MS = 20_000;
const TICK_MS = 10_000;
const TICK_MAX_JOBS = 500;
const TICK_MAX_MS = 8_000;
const KEEP_FINISHED_DAYS = 7;
const PRUNE_EVERY_MS = 3_600_000;

const handlers = new Map<string, Registration>();

/** Quickly's per-kind attempt limits; anything else gets 3. */
export const JOB_ATTEMPTS: Record<string, number> = {
  webhook_delivery: 5,
  notification_dispatch: 3,
  queue_audit: 2,
  retention_sweep: 1,
  csv_import: 5,
};

export function registerJob(kind: string, handler: JobHandler, opts: { maxAttempts?: number } = {}): void {
  handlers.set(kind, { handler, maxAttempts: opts.maxAttempts ?? JOB_ATTEMPTS[kind] ?? 3 });
}

export function hasJobHandler(kind: string): boolean {
  return handlers.has(kind);
}

export function backoffSeconds(attempt: number): number {
  return 30 * 2 ** Math.min(Math.max(attempt - 1, 0), 8);
}

export function errorText(err: unknown): string {
  const e = err as { name?: string; message?: string };
  return `${e?.name ?? 'Error'}: ${e?.message ?? String(err)}`.slice(0, 4000);
}

export interface EnqueueOptions {
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

/** Returns the job id (the existing one when deduplicated). */
export async function enqueueJob(kind: string, payload: Record<string, unknown> = {}, opts: EnqueueOptions = {}): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? handlers.get(kind)?.maxAttempts ?? JOB_ATTEMPTS[kind] ?? 3;
  const runAt = (opts.runAt ?? new Date()).toISOString();
  if (!opts.dedupeKey) {
    const row = await one<{ id: string }>(
      `insert into mailcrm_job (kind, payload, max_attempts, run_at) values ($1, $2::jsonb, $3, $4) returning id`,
      [kind, JSON.stringify(payload), maxAttempts, runAt],
    );
    kick();
    return row!.id;
  }
  const id = await transaction(async (client) => {
    // Two callers enqueueing the same key at once would both miss the live row and race the unique
    // index; the lock makes the check-then-insert one step.
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`mailcrm_job:${opts.dedupeKey}`]);
    // finish() takes no lock, so a running job can end between the look and the flag. The flag
    // only counts while the job still runs (a flag on a finished job would be lost); otherwise
    // look again: it may be queued once more (a rerun), or gone, and then a new one is queued.
    for (let look = 0; look < 3; look++) {
      const { rows } = await client.query<{ id: string; status: string }>(
        `select id, status from mailcrm_job where dedupe_key = $1 and status in ('queued', 'running') limit 1`,
        [opts.dedupeKey],
      );
      const live = rows[0];
      if (!live) break;
      if (live.status !== 'running') return live.id;
      const flagged = await client.query(
        `update mailcrm_job set rerun_requested = true, payload = $2::jsonb, updated_at = now() where id = $1 and status = 'running'`,
        [live.id, JSON.stringify(payload)],
      );
      if (flagged.rowCount) return live.id;
    }
    const ins = await client.query<{ id: string }>(
      `insert into mailcrm_job (kind, dedupe_key, payload, max_attempts, run_at) values ($1, $2, $3::jsonb, $4, $5) returning id`,
      [kind, opts.dedupeKey, JSON.stringify(payload), maxAttempts, runAt],
    );
    return ins.rows[0]!.id;
  });
  kick();
  return id;
}

async function claim(): Promise<JobRow | null> {
  return one<JobRow>(
    `update mailcrm_job j
        set status = 'running', attempts = j.attempts + 1,
            lease_until = now() + make_interval(secs => $1), updated_at = now()
      where j.id = (
        select id from mailcrm_job
         where (status = 'queued' and run_at <= now())
            or (status = 'running' and lease_until < now())
         order by (kind like 'recalculate%') desc, run_at, id
         limit 1
         for update skip locked)
      returning j.*`,
    [LEASE_SECONDS],
  );
}

async function finish(job: JobRow, err: unknown | null): Promise<void> {
  if (err === null) {
    // A request that came in while it ran: run once more rather than drop that change.
    await exec(
      `update mailcrm_job
          set status = case when rerun_requested then 'queued' else 'completed' end,
              attempts = case when rerun_requested then 0 else attempts end,
              run_at = now(), rerun_requested = false, lease_until = null, last_error = null,
              finished_at = case when rerun_requested then null else now() end, updated_at = now()
        where id = $1`,
      [job.id],
    );
    return;
  }
  const text = errorText(err);
  if (job.attempts >= job.max_attempts) {
    await exec(
      `update mailcrm_job set status = 'failed', last_error = $2, lease_until = null, finished_at = now(), updated_at = now() where id = $1`,
      [job.id, text],
    );
    logger.warn({ jobId: job.id, kind: job.kind, err: text }, 'MailCRM job failed for good');
    return;
  }
  await exec(
    `update mailcrm_job set status = 'queued', last_error = $2, lease_until = null,
            run_at = now() + make_interval(secs => $3), updated_at = now()
      where id = $1`,
    [job.id, text, backoffSeconds(job.attempts)],
  );
}

async function runOne(job: JobRow): Promise<void> {
  const reg = handlers.get(job.kind);
  if (!reg) {
    await finish({ ...job, attempts: job.max_attempts }, new Error(`No handler for job kind ${job.kind}`));
    return;
  }
  if (job.attempts > job.max_attempts) {
    await finish(job, new Error('Lease expired after the last attempt'));
    return;
  }
  const beat = setInterval(() => {
    exec(`update mailcrm_job set lease_until = now() + make_interval(secs => $2), updated_at = now() where id = $1 and status = 'running'`, [
      job.id,
      LEASE_SECONDS,
    ]).catch(() => undefined);
  }, HEARTBEAT_MS);
  try {
    await reg.handler(job.payload ?? {}, job);
    await finish(job, null);
  } catch (err) {
    await finish(job, err);
  } finally {
    clearInterval(beat);
  }
}

let timer: NodeJS.Timeout | null = null;
let pruneTimer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let stopping = false;

/** One pass: at most 500 jobs or 8 s, whichever first. Never two passes at once. */
export async function runJobsTick(): Promise<number> {
  if (running) return 0;
  let count = 0;
  const started = Date.now();
  const pass = (async () => {
    while (!stopping && count < TICK_MAX_JOBS && Date.now() - started < TICK_MAX_MS) {
      const job = await claim();
      if (!job) break;
      count++;
      await runOne(job);
    }
  })();
  running = pass;
  try {
    await pass;
  } catch (err) {
    logger.error({ err }, 'MailCRM job tick failed');
  } finally {
    running = null;
  }
  return count;
}

/** Run soon after an enqueue instead of waiting up to 10 s (no-op when the runner is stopped). */
export function kick(): void {
  if (!timer || stopping) return;
  setImmediate(() => void runJobsTick());
}

export async function pruneFinishedJobs(): Promise<number> {
  return exec(
    `delete from mailcrm_job where status in ('completed', 'failed') and finished_at < now() - make_interval(days => $1)`,
    [KEEP_FINISHED_DAYS],
  );
}

export function startJobRunner(): void {
  if (timer) return;
  stopping = false;
  timer = setInterval(() => void runJobsTick(), TICK_MS);
  pruneTimer = setInterval(() => void pruneFinishedJobs().catch(() => undefined), PRUNE_EVERY_MS);
  void runJobsTick();
}

export async function stopJobRunner(): Promise<void> {
  stopping = true;
  if (timer) clearInterval(timer);
  if (pruneTimer) clearInterval(pruneTimer);
  timer = null;
  pruneTimer = null;
  // The job that is running finishes (its lease would hand it to the next process anyway).
  await running?.catch(() => undefined);
}

export interface JobBacklog {
  queued: number;
  running: number;
  failedLastDay: number;
  oldestQueuedAt: string | null;
}

export async function jobBacklog(): Promise<JobBacklog> {
  const r = await one<{ queued: string; running: string; failed: string; oldest: Date | null }>(
    `select count(*) filter (where status = 'queued') as queued,
            count(*) filter (where status = 'running') as running,
            count(*) filter (where status = 'failed' and finished_at > now() - interval '1 day') as failed,
            min(run_at) filter (where status = 'queued') as oldest
       from mailcrm_job`,
  );
  return {
    queued: Number(r?.queued ?? 0),
    running: Number(r?.running ?? 0),
    failedLastDay: Number(r?.failed ?? 0),
    oldestQueuedAt: r?.oldest ? new Date(r.oldest).toISOString() : null,
  };
}

export async function activeJobsOfKind(prefix: string): Promise<number> {
  const rows = await many<{ n: string }>(
    `select count(*) as n from mailcrm_job where status in ('queued', 'running') and kind like $1 || '%'`,
    [prefix],
  );
  return Number(rows[0]?.n ?? 0);
}
