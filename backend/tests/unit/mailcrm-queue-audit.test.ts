import { describe, expect, it, vi } from 'vitest';
import { CRITICAL_CODES, REASON_CODES, healthScore, scoreBetter } from '../../src/modules/mailcrm/queue/audit';
import { businessDaysBetween, looksUniformRandom } from '../../src/modules/mailcrm/queue/validate';

vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(),
  many: vi.fn(),
  one: vi.fn(),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn() },
}));

// vi.mock is hoisted above the imports, so the modules load against this stand-in pool.
/** The queue audit's scoring and the validator's helpers (docs/mailcrm.md §Queue audit), against Quickly's. */

const report = (violations: Record<string, number>, unscheduledDue = 0, placed = 0) => ({
  ok: false,
  violated: true,
  severity: 'warning' as const,
  total: 0,
  violations,
  codes: Object.keys(violations),
  truncated: false,
  generatedAt: '2026-12-10T00:00:00Z',
  efficiency: {
    windowDays: 7,
    capacity: 100,
    placed,
    utilizationPct: 0,
    unscheduledDue,
    eligibleEnrollments: 0,
    volumeOk: false,
    bad: false,
  },
});

describe('queue audit score', () => {
  it('counts broken rules, then unscheduled demand, then placed sends (more is better)', () => {
    expect(healthScore(report({ over_capacity: 2, slot_in_past: 1 }, 5, 40))).toEqual([3, 5, -40]);
  });

  it('leaves slot_beyond_horizon out: it is the storage bound of whichever engine wrote the queue', () => {
    expect(healthScore(report({ slot_beyond_horizon: 900 }))[0]).toBe(0);
  });

  it('keeps a trial only when strictly better; a tie is no improvement', () => {
    expect(scoreBetter([0, 0, -10], [1, 0, -10])).toBe(true);
    expect(scoreBetter([1, 0, -10], [1, 0, -10])).toBe(false);
    expect(scoreBetter([1, 2, -10], [1, 3, 0])).toBe(true);
    expect(scoreBetter([1, 3, -11], [1, 3, -10])).toBe(true);
    expect(scoreBetter([2, 0, -99], [1, 9, 0])).toBe(false);
  });

  it("has Quickly's codes and critical set", () => {
    expect(REASON_CODES).toHaveLength(17);
    expect([...CRITICAL_CODES].sort()).toEqual(
      ['duplicate_slot', 'global_rebuild_failed', 'missing_next_step', 'over_capacity', 'queue_audit_error', 'slot_inbox_unassigned'],
    );
  });
});

describe('validate queue helpers', () => {
  it('counts sending days after the start, up to and including the end', () => {
    // 2026-12-07 is a Monday.
    expect(businessDaysBetween('2026-12-07', '2026-12-07', [0, 1, 2, 3, 4])).toBe(0);
    expect(businessDaysBetween('2026-12-07', '2026-12-08', [0, 1, 2, 3, 4])).toBe(1);
    expect(businessDaysBetween('2026-12-11', '2026-12-14', [0, 1, 2, 3, 4])).toBe(1); // Fri → Mon
    expect(businessDaysBetween('2026-12-07', '2026-12-14', [0, 1, 2, 3, 4, 5, 6])).toBe(7);
  });

  it('judges jitter samples with the chi-square band', () => {
    expect(looksUniformRandom([1, 2, 3], 10)).toBe(false); // too few to judge
    const uniform = Array.from({ length: 200 }, (_, i) => (i % 180) + 1);
    expect(looksUniformRandom(uniform, 180)).toBe(true);
    expect(looksUniformRandom(new Array(200).fill(1), 180)).toBe(false);
    expect(looksUniformRandom([0, 1, 2, 3, 4], 10)).toBe(false); // out of range
  });
});
