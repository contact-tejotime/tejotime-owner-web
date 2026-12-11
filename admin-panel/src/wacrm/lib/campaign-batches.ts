// Import-free on purpose: `npm run test:wacrm-campaigns` (repo root) runs this file through tsx and
// checks it against the backend's own copy, backend/src/lib/wacrm-campaign.ts.
//
// A hand copy of the backend's splitBatches and estimatedDays, for the wizard's live preview
// ("1,100 contacts → 6 batches: 200, 200, 200, 200, 200, 100"). The server splits the campaign
// itself when it is created; this only shows what it will do. Change the two together.

/**
 * The sizes of the batches `total` stores split into: full batches of `size`, then the rest.
 * 1,100 at 200 → [200, 200, 200, 200, 200, 100]. No stores, or no valid size → no batches.
 */
export function splitBatches(total: number, size: number): number[] {
  if (!Number.isInteger(size) || size < 1) return [];
  const n = Math.max(0, Math.floor(total));
  const out: number[] = [];
  for (let left = n; left > 0; left -= size) out.push(Math.min(size, left));
  return out;
}

/**
 * Days the batches take with the daily auto-send: one batch a day, and a batch bigger than the
 * daily cap spread over as many days as it needs.
 */
export function estimatedDays(batches: readonly number[], dailyCap: number): number {
  const cap = Math.max(1, Math.floor(dailyCap));
  return batches.reduce((days, b) => days + Math.max(1, Math.ceil(b / cap)), 0);
}

/** The preview's list of sizes: all of them up to 12, then "…" and the last one. */
export function batchSizesLabel(batches: readonly number[]): string {
  const fmt = (n: number) => n.toLocaleString("en-US");
  if (batches.length <= 12) return batches.map(fmt).join(", ");
  return `${batches.slice(0, 11).map(fmt).join(", ")}, …, ${fmt(batches[batches.length - 1])}`;
}
