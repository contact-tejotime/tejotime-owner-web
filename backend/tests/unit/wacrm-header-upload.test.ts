import { describe, expect, it, vi } from 'vitest';

// broadcasts.service imports the pool; nothing here touches the database.
vi.mock('../../src/db/pool', () => ({ exec: vi.fn(), many: vi.fn(), one: vi.fn(), transaction: vi.fn(), pool: { on: vi.fn() } }));

/**
 * The words a header upload refusal reaches the page in (WACRM broadcasts and campaigns). On
 * 2026-12-14 the page said only "WhatsApp refused the header file: Something went wrong", which read
 * like a bad file, while Meta was answering every upload from our number with HTTP 500 #131000.
 * Not end to end: a refused upload needs the header file read from the bucket first, and the smoke
 * scripts run with S3 pointed nowhere (smoke-wacrm-campaigns.mjs proves the re-use that avoids it).
 */
describe('headerUploadError', () => {
  it("says a 500 / #131000 is on WhatsApp's side, that nothing was sent, and keeps Meta's trace id", async () => {
    const { headerUploadError } = await import('../../src/modules/wacrm/broadcasts.service');
    const err = headerUploadError({ status: 500, metaCode: 131000, message: 'Something went wrong', trace: 'A9LWdReJ9VKFQnQcTK9fBh7' });
    expect(err.httpStatus).toBe(502);
    expect(err.code).toBe('META_REFUSED');
    expect(err.message).toBe(
      "WhatsApp could not take the header file just now (Meta error 131000: Something went wrong). The problem is on WhatsApp's side and nothing was sent. Try again later.",
    );
    expect(err.details).toEqual([{ field: 'fbtrace_id', rule: 'A9LWdReJ9VKFQnQcTK9fBh7', message: "Meta's trace id, for its support" }]);
    // Any 5xx is theirs, whatever the code.
    expect(headerUploadError({ status: 503 }).message).toMatch(/^WhatsApp could not take the header file just now \(Meta\)/);
  });

  it('calls a 4xx a refusal of the file, with Meta\'s own words', async () => {
    const { headerUploadError } = await import('../../src/modules/wacrm/broadcasts.service');
    const err = headerUploadError({ status: 400, metaCode: 100, message: 'Param file must be a file with one of the following types' });
    expect(err.message).toBe(
      'WhatsApp refused the header file (Meta error 100: Param file must be a file with one of the following types). Nothing was sent.',
    );
    expect(err.details).toBeUndefined();
    expect(headerUploadError({ status: 200, message: 'no media id' }).message).toBe('WhatsApp refused the header file (Meta: no media id). Nothing was sent.');
  });
});
