import { afterEach, describe, expect, it, vi } from 'vitest';
import { setMxLookupForTests } from '../../src/modules/mailcrm/mx';
import { NOT_CHECKED_PROVIDER, previewCsvImport, providerCounts } from '../../src/modules/mailcrm/campaign-leads.service';

// vi.mock is hoisted above the imports: the leads service loads against this stand-in pool. The
// review itself never touches the database.
vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(),
  many: vi.fn(),
  one: vi.fn(),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn() },
}));

/**
 * The review before an add or a CSV import (docs/mailcrm.md §Leads) counts the leads' mail
 * providers. On 2026-12-14 the review of a 32,824-lead CSV (9,506 domains) never answered: one MX
 * lookup per domain, one after another, about 37 minutes. The panel showed "Could not reach the
 * backend API … (fetch failed)". It now looks up the busiest domains first, 20 at a time, within a
 * time budget, and counts the rest as not checked yet.
 */

const GOOGLE = [{ exchange: 'aspmx.l.google.com', priority: 1 }];
const never = () => new Promise<never>(() => undefined);

afterEach(() => setMxLookupForTests(null));

describe('the import review', () => {
  it('reviews a CSV of 1,000 domains in about a second, not one lookup after another (25 s)', async () => {
    setMxLookupForTests(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return GOOGLE;
    });
    const csv = ['email,name', ...Array.from({ length: 1000 }, (_, i) => `owner@shop${i}.example,Shop ${i}`)].join('\n');
    const t0 = Date.now();
    const r = await previewCsvImport(Buffer.from(csv));
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.totalValid).toBe(1000);
    expect(r.providers).toEqual({ 'Google Workspace': 1000 });
  }, 30_000);

  it('stops at its time budget and counts the leads it did not reach as not checked yet', async () => {
    setMxLookupForTests(async (domain) => (domain === 'fast.example' ? GOOGLE : never()));
    const emails = ['a@fast.example', 'b@fast.example', 'c@hangs.example'];
    const t0 = Date.now();
    const counts = await providerCounts(emails, { budgetMs: 150 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(counts).toEqual({ 'Google Workspace': 2, [NOT_CHECKED_PROVIDER]: 1 });
  });

  it('looks up the domains with the most leads first, so the budget covers the most leads', async () => {
    let calls = 0;
    // The first lookup answers; every later one hangs past the budget.
    setMxLookupForTests(async () => (calls++ === 0 ? GOOGLE : never()));
    const emails = ['one@small.example', 'x@big.example', 'y@big.example', 'z@big.example'];
    const counts = await providerCounts(emails, { budgetMs: 150, concurrency: 1 });
    expect(counts).toEqual({ 'Google Workspace': 3, [NOT_CHECKED_PROVIDER]: 1 });
  });

  it('still counts a domain whose lookup failed as Unknown, not as unchecked', async () => {
    setMxLookupForTests(async (domain) => {
      if (domain === 'gone.example') throw Object.assign(new Error('queryMx ENOTFOUND'), { code: 'ENOTFOUND' });
      return GOOGLE;
    });
    const counts = await providerCounts(['a@ok.example', 'b@gone.example'], { budgetMs: 2000 });
    expect(counts).toEqual({ 'Google Workspace': 1, Unknown: 1 });
  });
});
