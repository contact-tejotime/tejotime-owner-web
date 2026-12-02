/**
 * Turns the rows a WACRM poll returns into the INSERT / UPDATE / DELETE events the CRM's screens
 * were written against (Supabase Realtime's payloads). docs/wacrm.md §Live updates.
 *
 * Pure and import-free on purpose: `npm run test:wacrm-events` runs it as plain TypeScript.
 *
 * Why it matters: each poll re-reads an overlap of the previous one (a transaction can commit after
 * the cursor it started before), so the same row version arrives more than once. The inbox adds 1
 * to a conversation's unread badge on every INSERT, so a repeat must never become a second event.
 *
 *   - a row version (id + updated_at) already delivered: dropped;
 *   - a row with `deleted_at` set: DELETE (a reaction taken back);
 *   - an id never delivered before, created inside this poll's window: INSERT;
 *   - anything else: UPDATE.
 */

export type ChangeType = "INSERT" | "UPDATE" | "DELETE";

export interface RowChange<T> {
  eventType: ChangeType;
  new: T;
  old: Partial<T>;
}

export interface VersionedRow {
  id: string;
  updated_at?: string | null;
  created_at?: string | null;
  deleted_at?: string | null;
}

/** How many row versions to remember; the oldest are forgotten first. */
export const SEEN_LIMIT = 5000;

export class ChangeTracker {
  private readonly seen = new Map<string, string>();

  constructor(private readonly limit = SEEN_LIMIT) {}

  /**
   * The events for one poll. `windowStartMs` is where this poll's window begins (the previous
   * cursor minus the server's overlap): a row created at or after it is new.
   */
  changes<T extends VersionedRow>(kind: string, rows: readonly T[], windowStartMs: number): RowChange<T>[] {
    const out: RowChange<T>[] = [];
    for (const row of rows) {
      const key = `${kind}:${row.id}`;
      const version = row.updated_at ?? row.created_at ?? "";
      const previous = this.seen.get(key);
      if (previous !== undefined && previous === version) continue;
      // Never step back to an older version (two polls answered out of order).
      if (previous !== undefined && version && previous && Date.parse(version) < Date.parse(previous)) continue;

      this.remember(key, version);
      if (row.deleted_at) {
        out.push({ eventType: "DELETE", new: row, old: row });
      } else if (previous === undefined && row.created_at && Date.parse(row.created_at) >= windowStartMs) {
        out.push({ eventType: "INSERT", new: row, old: {} });
      } else {
        out.push({ eventType: "UPDATE", new: row, old: { id: row.id } as Partial<T> });
      }
    }
    return out;
  }

  /** Mark a version as already delivered (a row the screen loaded or wrote itself). */
  remember(key: string, version: string) {
    this.seen.delete(key);
    this.seen.set(key, version);
    if (this.seen.size > this.limit) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
  }

  get size() {
    return this.seen.size;
  }
}

/** Poll every 2 s while the tab is visible, every 15 s while hidden, and back off on errors. */
export function nextPollDelay(visible: boolean, consecutiveErrors: number): number {
  const base = visible ? 2_000 : 15_000;
  if (consecutiveErrors <= 0) return base;
  return Math.min(base * 2 ** Math.min(consecutiveErrors, 5), 60_000);
}

/** The server re-reads this much before each cursor (events.service.ts OVERLAP). */
export const SERVER_OVERLAP_MS = 10_000;
