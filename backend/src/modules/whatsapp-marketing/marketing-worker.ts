import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { exec, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppTemplate } from '../../integrations/whatsapp';
import { MARKETING_STOPPED_CODES, RATE_LIMIT_CODES } from '../../lib/whatsapp-errors';

/**
 * The WhatsApp Messaging background sender (docs/whatsapp-marketing.md). "Send" only writes a
 * batch and its queued rows; this loop sends them one at a time, ~1 a second
 * (WHATSAPP_MARKETING_SEND_INTERVAL_MS), so a batch carries on when the owner leaves the page and
 * resumes after a restart.
 *
 * In-process, like the cron jobs: the backend runs as ONE replica (CLAUDE.md §9). The claim still
 * uses `for update skip locked`, so two processes on one database (a laptop pointed at preprod)
 * could never send the same row twice — and a batch is only sent by a server with the same
 * WHATSAPP_TEST_TO it was created under (`whatsapp_batch.test_to`), so a laptop in test mode never
 * picks up, and diverts to its test number, a real batch.
 *
 * A message is never sent twice. A request that throws, or a server that stops mid-send, could
 * already have reached Meta, so those rows are failed (`network` / `interrupted`) for the owner to
 * retry by hand rather than resent automatically. Only Meta's explicit throttling errors put a row
 * back in the queue (up to 3 tries), because those are certain not to have been delivered.
 *
 * WACRM broadcasts (docs/wacrm.md) ride this same queue (`whatsapp_batch.source = 'wacrm'`). Nothing
 * here depends on the template list in code: a row carries its own name, language and rendered
 * components. The one rule a WACRM batch must keep: a draft or scheduled batch has NO message rows,
 * and a batch becomes 'sending' in the same transaction that inserts them — otherwise
 * finishBatchIfDone would complete it as empty.
 */

const IDLE_MS = 5_000;
const RATE_LIMIT_BACKOFF_MS = 30_000;
const MAX_ATTEMPTS = 3;

/** This server's test number (digits), or null for a real sender. */
function serverTestTo(): string | null {
  return env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null;
}

/** A batch with nothing left to send is complete. */
async function finishBatchIfDone(batchId: string | null): Promise<void> {
  await exec(
    `update whatsapp_batch b set status = 'completed', finished_at = now()
      where b.status = 'sending' and ($1::uuid is null or b.id = $1)
        and not exists (select 1 from whatsapp_message m where m.batch_id = b.id and m.status in ('queued', 'sending'))`,
    [batchId],
  );
}

/**
 * Rows left 'sending' by a server that stopped mid-send may or may not have reached Meta. Failing
 * them (rather than resending) is what keeps a store from getting the same message twice.
 */
export async function recoverInterruptedSends(): Promise<number> {
  const n = await exec(
    `update whatsapp_message set status = 'failed', failed_at = now(), error_code = 'interrupted'
      where status = 'sending'
        and batch_id in (select id from whatsapp_batch where test_to is not distinct from $1)`,
    [serverTestTo()],
  );
  if (n > 0) logger.warn({ count: n }, 'WhatsApp marketing: sends interrupted by a restart were failed, not resent');
  await finishBatchIfDone(null);
  return n;
}

export type TickResult = 'idle' | 'sent' | 'failed' | 'skipped' | 'rate_limited';

/** One step of the loop: claims and sends the oldest queued message of this server's batches. */
export async function processNextMessage(): Promise<TickResult> {
  // No credentials: leave the queue alone. The batch shows as waiting and goes out once they are
  // set, instead of every row failing. (WHATSAPP_ENABLED plays no part: see marketingSendingReady.)
  if (!marketingSendingReady()) return 'idle';

  const row = await one<{
    id: string;
    batch_id: string;
    /** One of the two is set: a store, or a number typed into a WACRM broadcast (migration 0054). */
    business_id: string | null;
    prospect_id: string | null;
    phone: string;
    template_name: string;
    language: string;
    components: unknown[];
    attempts: number;
  }>(
    `update whatsapp_message m set status = 'sending', attempts = m.attempts + 1
      where m.id = (
        select q.id from whatsapp_message q
          join whatsapp_batch b on b.id = q.batch_id
         where q.status = 'queued' and b.status = 'sending' and b.test_to is not distinct from $1
         order by q.created_at, q.id
         limit 1
         for update of q skip locked)
      returning m.id, m.batch_id, m.business_id, m.prospect_id, m.phone, m.template_name, m.language, m.components, m.attempts`,
    [serverTestTo()],
  );
  if (!row) {
    await finishBatchIfDone(null);
    return 'idle';
  }

  try {
    // Re-read the store (or typed number) at its turn: a Stop reply or "Mark invalid" since the
    // batch was created wins.
    const store = row.prospect_id
      ? await one<{ whatsapp_opted_out: boolean; whatsapp_invalid: boolean }>(
          'select opted_out as whatsapp_opted_out, invalid as whatsapp_invalid from wacrm_prospect where id = $1',
          [row.prospect_id],
        )
      : await one<{ whatsapp_opted_out: boolean; whatsapp_invalid: boolean }>(
          'select whatsapp_opted_out, whatsapp_invalid from business where id = $1',
          [row.business_id],
        );
    if (!store || store.whatsapp_opted_out || store.whatsapp_invalid) {
      await exec(`update whatsapp_message set status = 'skipped', error_code = $2 where id = $1`, [
        row.id,
        store?.whatsapp_invalid && !store.whatsapp_opted_out ? 'invalid' : 'opted_out',
      ]);
      return 'skipped';
    }

    const result = await sendWhatsAppTemplate({
      to: row.phone,
      name: row.template_name,
      language: row.language,
      components: row.components,
    });

    if (result.id) {
      // A webhook status can land before this update; it then simply finds no row for its wamid
      // (the same race the customer messages have). The next status still applies.
      await exec(
        `update whatsapp_message set status = case when status = 'sending' then 'sent' else status end,
                wamid = $2, sent_at = coalesce(sent_at, now())
          where id = $1`,
        [row.id, result.id],
      );
      if (row.prospect_id) {
        await exec('update wacrm_prospect set last_whatsapp_at = now() where id = $1', [row.prospect_id]);
      } else {
        await exec('update business set last_whatsapp_at = now() where id = $1', [row.business_id]);
      }
      return 'sent';
    }

    const code = result.errorCode ?? 'unknown';
    if (code === 'disabled') {
      // Switched off between the claim and the send: back in the queue, the try not counted.
      await exec(`update whatsapp_message set status = 'queued', attempts = greatest(attempts - 1, 0) where id = $1`, [row.id]);
      return 'idle';
    }
    if (RATE_LIMIT_CODES.has(code) && row.attempts < MAX_ATTEMPTS) {
      await exec(`update whatsapp_message set status = 'queued' where id = $1`, [row.id]);
      return 'rate_limited';
    }
    await exec(
      `update whatsapp_message set status = 'failed', failed_at = now(), error_code = $2, error_message = $3
        where id = $1`,
      [row.id, code, result.errorMessage ?? null],
    );
    if (MARKETING_STOPPED_CODES.has(code)) {
      if (row.prospect_id) await exec('update wacrm_prospect set opted_out = true where id = $1', [row.prospect_id]);
      else await exec('update business set whatsapp_opted_out = true where id = $1', [row.business_id]);
    }
    return 'failed';
  } finally {
    await finishBatchIfDone(row.batch_id);
  }
}

let running = false;
let stopping = false;
let wakeIdle: (() => void) | null = null;

/** An idle wait that a new batch (pokeMarketingWorker) or shutdown cuts short. */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      wakeIdle = null;
      resolve();
    }
    wakeIdle = done;
  });
}

/** The throttle between two sends. Deliberately NOT cut short by a poke: it is the rate limit. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function run(): Promise<void> {
  try {
    await recoverInterruptedSends();
  } catch (err) {
    logger.error({ err }, 'WhatsApp marketing: could not recover interrupted sends');
  }
  while (!stopping) {
    let result: TickResult;
    try {
      result = await processNextMessage();
    } catch (err) {
      logger.error({ err }, 'WhatsApp marketing: send step failed');
      result = 'idle';
    }
    if (stopping) break;
    if (result === 'idle') await idle(IDLE_MS);
    else if (result === 'rate_limited') await pause(RATE_LIMIT_BACKOFF_MS);
    else if (result !== 'skipped') await pause(env.WHATSAPP_MARKETING_SEND_INTERVAL_MS);
  }
  running = false;
}

/** Started once by server.ts. Tests that build the app (createApp) never start it. */
export function startMarketingWorker(): void {
  if (running) return;
  running = true;
  stopping = false;
  void run();
}

export function stopMarketingWorker(): void {
  stopping = true;
  wakeIdle?.();
}

/** A batch was just created: stop idling and send now. */
export function pokeMarketingWorker(): void {
  wakeIdle?.();
}
