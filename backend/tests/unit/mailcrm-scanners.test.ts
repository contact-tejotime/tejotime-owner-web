import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Mail scanners' opens and clicks are not recorded (owner, 2026-12-11; docs/mailcrm.md §5A.3). This
 * file needs no database and no network. It proves:
 *   - mailScanner() recognises the two scanners of the owner's live test by what they sent, and
 *     nothing that a person's browser or mail app sends;
 *   - recordOpen / recordClick still answer a scanner (the click's destination) but write nothing and
 *     emit no event, so there is no count, notification or webhook. A person's open and click are
 *     recorded as before.
 * scripts/smoke-mailcrm-tracking.mjs proves the same over HTTP, through a real send.
 */

vi.hoisted(() => {
  // Before any import reads config/env (dotenv never overrides what is already set).
  Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'error', ENCRYPTION_DATA_KEY: '', MAILCRM_MODE: 'production' });
});

const db = vi.hoisted(() => ({ one: vi.fn(), transaction: vi.fn() }));
vi.mock('../../src/db/pool', () => ({
  ...db,
  many: vi.fn(async () => []),
  exec: vi.fn(async () => 1),
  pool: { on: vi.fn(), query: vi.fn(), totalCount: 0, idleCount: 0, waitingCount: 0 },
}));
const events = vi.hoisted(() => ({ emitMailcrmEvent: vi.fn(async () => undefined) }));
vi.mock('../../src/modules/mailcrm/events', () => events);
vi.mock('../../src/modules/mailcrm/time', () => ({ mailcrmNow: vi.fn(async () => new Date('2026-12-11T11:00:00Z')) }));

import { mailScanner } from '../../src/modules/mailcrm/mail-scanners';
import { recordClick, recordOpen } from '../../src/modules/mailcrm/tracking-events';

// What the owner's live test recorded on 2026-12-11.
const GOOGLE_SCANNER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/42.0.2311.135 Safari/537.36 Edge/12.246 Mozilla/5.0';
const ZOHO_SCANNER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';
const GMAIL_PROXY_UA = 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)';
const MAC_CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
// What people's mail apps and browsers send, which must never be taken for a scanner.
const PEOPLE_UAS = {
  'Gmail (Google image proxy)': GMAIL_PROXY_UA,
  'Chrome on a Mac': MAC_CHROME_UA,
  'Chromium Edge ("Edg/")': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
  'legacy Edge, as it really wrote itself': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.102 Safari/537.36 Edge/18.19041',
  'Outlook for Windows': 'Mozilla/4.0 (compatible; MSIE 7.0; Windows NT 10.0; WOW64; Trident/7.0; .NET4.0C; .NET4.0E; Microsoft Outlook 16.0.17928; ms-office; MSOffice 16)',
  'Apple Mail': 'Mozilla/5.0',
  'Yahoo (image proxy)': 'YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html',
  'iPhone Safari': 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',
};

describe('which requests are a mail scanner', () => {
  it("knows Google's delivery-time scanner by its made-up user agent, on a pixel or a link, from anywhere", () => {
    expect(mailScanner('open', '209.85.238.76', GOOGLE_SCANNER_UA)).toBe('google_scanner');
    expect(mailScanner('click', '209.85.238.76', GOOGLE_SCANNER_UA)).toBe('google_scanner');
    expect(mailScanner('open', null, GOOGLE_SCANNER_UA)).toBe('google_scanner');
    // Another EdgeHTML build with the same trailing "Mozilla/5.0" is the same scanner.
    expect(mailScanner('open', '66.249.84.1', GOOGLE_SCANNER_UA.replace('Edge/12.246', 'Edge/12.10240'))).toBe('google_scanner');
  });

  it("knows a click from Zoho's network, however the address is written", () => {
    for (const ip of ['103.89.75.49', '::ffff:103.89.75.49', '2400:6d20:10::25', '2400:6D20:10:0::25', '136.143.188.10']) {
      expect(mailScanner('click', ip, ZOHO_SCANNER_UA), ip).toBe('zoho_network');
    }
    // A person's user agent changes nothing: no person clicks from Zoho's servers.
    expect(mailScanner('click', '103.89.75.49', MAC_CHROME_UA)).toBe('zoho_network');
  });

  it("follows the edges of Zoho's ranges", () => {
    expect(mailScanner('click', '103.89.74.0', ZOHO_SCANNER_UA)).toBe('zoho_network');
    expect(mailScanner('click', '103.89.75.255', ZOHO_SCANNER_UA)).toBe('zoho_network');
    expect(mailScanner('click', '103.89.73.255', ZOHO_SCANNER_UA)).toBeNull();
    expect(mailScanner('click', '103.89.76.0', ZOHO_SCANNER_UA)).toBeNull();
  });

  it("still counts an open from Zoho's network: Zoho Mail may load a reader's images through its servers", () => {
    expect(mailScanner('open', '103.89.75.49', 'Mozilla/5.0')).toBeNull();
    expect(mailScanner('open', '2400:6d20:10::25', ZOHO_SCANNER_UA)).toBeNull();
  });

  it('takes no mail app or browser for a scanner', () => {
    for (const [who, ua] of Object.entries(PEOPLE_UAS)) {
      expect(mailScanner('open', '74.125.209.105', ua), who).toBeNull();
      expect(mailScanner('click', '198.51.100.23', ua), who).toBeNull();
      expect(mailScanner('click', '2001:db8::1', ua), who).toBeNull();
    }
  });

  it('is not thrown by a missing or odd address or user agent', () => {
    expect(mailScanner('click', null, null)).toBeNull();
    expect(mailScanner('click', 'not-an-ip', '')).toBeNull();
    expect(mailScanner('click', 'fe80::1%eth0', null)).toBeNull();
    expect(mailScanner('open', '', '')).toBeNull();
  });
});

describe('recording opens and clicks', () => {
  const LOG = { id: 'log-1', lead_id: 'lead-1', campaign_id: 'camp-1' };
  const LINK = { email_log_id: 'log-1', original_url: 'https://www.tejotime.com', lead_id: 'lead-1', campaign_id: 'camp-1' };
  let client: { query: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    // A known token; no known IP and no repeat within 5 s.
    client = { query: vi.fn(async (..._args: unknown[]) => ({ rowCount: 0, rows: [] })) };
    db.transaction.mockImplementation(async (fn: (c: typeof client) => unknown) => fn(client));
  });

  it("does not record Google's scanner loading the pixel, nor tell anyone", async () => {
    db.one.mockResolvedValueOnce(LOG);
    expect(await recordOpen('open-token', '209.85.238.76', GOOGLE_SCANNER_UA)).toBe(false);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });

  it('records a person opening it in Gmail, and tells the listeners', async () => {
    db.one.mockResolvedValueOnce(LOG);
    expect(await recordOpen('open-token', '74.125.209.105', GMAIL_PROXY_UA)).toBe(true);
    const sql = client.query.mock.calls.map((c) => String(c[0]));
    expect(sql.some((s) => s.startsWith('insert into mailcrm_email_open'))).toBe(true);
    expect(events.emitMailcrmEvent).toHaveBeenCalledWith('email.opened', expect.objectContaining({ email_log_id: 'log-1', ip_address: '74.125.209.105' }));
  });

  it("sends Zoho's servers on to the page without recording a click or telling anyone", async () => {
    db.one.mockResolvedValueOnce(LINK);
    expect(await recordClick('link-token', '103.89.75.49', ZOHO_SCANNER_UA)).toBe('https://www.tejotime.com');
    expect(db.transaction).not.toHaveBeenCalled();
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });

  it("does the same for Google's scanner following a link", async () => {
    db.one.mockResolvedValueOnce(LINK);
    expect(await recordClick('link-token', '209.85.238.76', GOOGLE_SCANNER_UA)).toBe('https://www.tejotime.com');
    expect(db.transaction).not.toHaveBeenCalled();
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });

  it("records a person's click and tells the listeners", async () => {
    db.one.mockResolvedValueOnce(LINK);
    expect(await recordClick('link-token', '198.51.100.23', MAC_CHROME_UA)).toBe('https://www.tejotime.com');
    const sql = client.query.mock.calls.map((c) => String(c[0]));
    expect(sql.some((s) => s.startsWith('insert into mailcrm_email_click'))).toBe(true);
    expect(events.emitMailcrmEvent).toHaveBeenCalledWith('email.clicked', expect.objectContaining({ email_log_id: 'log-1', ip_address: '198.51.100.23' }));
  });

  it('still answers an unknown link with nothing to redirect to (a 404), scanner or not', async () => {
    db.one.mockResolvedValueOnce(null);
    expect(await recordClick('nope', '103.89.75.49', ZOHO_SCANNER_UA)).toBeNull();
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });
});
