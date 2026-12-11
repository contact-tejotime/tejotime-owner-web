import type { PoolClient } from 'pg';

/**
 * The queue lock: a transaction-level advisory lock. Every queue rebuild holds it while it clears and
 * rewrites the slots, so two rebuilds never plan into the same capacity at once.
 *
 * A transaction that deletes a row the slots point at (a campaign, an enrollment, a lead, a mailbox,
 * an A/B variant) takes it too, as its first statement. Otherwise its cascade into the slots waits
 * for the rebuild's uncommitted slots while the rebuild's new slots wait for the row being deleted,
 * and Postgres ends one of the two with "deadlock detected" (a 500 for the owner, or a failed
 * rebuild). With the lock the delete waits for the rebuild to finish, and the next rebuild waits for
 * the delete.
 */
export async function holdQueueLock(db: PoolClient): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(hashtext('mailcrm:queue_recalculate'))`);
}
