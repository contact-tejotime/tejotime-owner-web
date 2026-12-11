import { describe, expect, it, vi } from 'vitest';
import {
  bodySnippet,
  emailsIn,
  extractBouncedRecipient,
  extractEmail,
  looksLikeBounce,
  normaliseMessageId,
  referenceIds,
  stripHtmlTags,
} from '../../src/modules/mailcrm/unibox/parse';
import { leadFilterSql, parseRecoveryCsv } from '../../src/modules/mailcrm/leads.service';

// vi.mock is hoisted above the imports: the leads service loads against this stand-in pool.
vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(),
  many: vi.fn(),
  one: vi.fn(),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn() },
}));

/** Reading synced mail and the Leads page's helpers (docs/mailcrm.md §Unibox, §Leads), against Quickly's. */

describe('addresses and Message-IDs', () => {
  it('takes the bare, lower-cased address', () => {
    expect(extractEmail('Asha Rao <Asha@Example.COM>')).toBe('asha@example.com');
    expect(extractEmail('asha@example.com')).toBe('asha@example.com');
    expect(extractEmail('undisclosed-recipients:;')).toBe('');
    expect(emailsIn('A <a@x.io>, b@Y.io; a@x.io')).toEqual(['a@x.io', 'b@y.io']);
  });

  it('stores Message-IDs with their angle brackets and reads References in order', () => {
    expect(normaliseMessageId(' abc@host ')).toBe('<abc@host>');
    expect(normaliseMessageId('<abc@host>')).toBe('<abc@host>');
    expect(normaliseMessageId('')).toBe('');
    expect(referenceIds('<a@h> <b@h>\r\n <c@h>')).toEqual(['<a@h>', '<b@h>', '<c@h>']);
    expect(referenceIds(['<a@h>', '<b@h>'])).toEqual(['<a@h>', '<b@h>']);
  });
});

describe('snippets', () => {
  it('keeps only the new text, on one line, at most 180 characters', () => {
    expect(bodySnippet('Sounds good,\nlet us talk.\n\nOn Wed, Mar 4, 2026 at 1:18 PM Asha <a@x.io> wrote:\n> earlier', null)).toBe(
      'Sounds good, let us talk.',
    );
    expect(bodySnippet('Yes please\n> quoted line', null)).toBe('Yes please');
    // The "On … wrote:" header starts a line; an "on" in the reply itself is no quote (Quickly cut there).
    expect(bodySnippet('Let us talk on Tuesday.\n\nOn Wed, Mar 4, 2026 at 1:18 PM Asha <a@x.io> wrote:\n> hi', null)).toBe(
      'Let us talk on Tuesday.',
    );
    expect(bodySnippet('Thanks\n\nOn Wed, Mar 4, 2026 at 1:18 PM Asha Rao <\na@x.io> wrote:\n> hi', null)).toBe('Thanks');
    expect(bodySnippet('I wrote: on Monday we agreed.', null)).toBe('I wrote: on Monday we agreed.');
    expect(bodySnippet('x'.repeat(400), null)).toHaveLength(180);
  });

  it('reads HTML without tags, styles or the hidden preheader', () => {
    const html =
      '<html><head><style>p{color:red}</style></head><body><div style="display:none;max-height:0">Preview text</div><p>Hi &amp; welcome&nbsp;back</p></body></html>';
    expect(bodySnippet(null, html)).toBe('Hi & welcome back');
    expect(stripHtmlTags('<p>a&#39;b &#x41;</p>').trim()).toBe("a'b A");
  });
});

describe('bounce reports', () => {
  it('is a bounce only from mailer-daemon/postmaster with a bounce-like or empty subject', () => {
    expect(looksLikeBounce('mailer-daemon@zoho.com', 'Undelivered Mail Returned to Sender')).toBe(true);
    expect(looksLikeBounce('postmaster@outlook.com', 'Delivery Status Notification (Failure)')).toBe(true);
    expect(looksLikeBounce('MAILER-DAEMON@example.com', '')).toBe(true);
    expect(looksLikeBounce('mailer-daemon@zoho.com', 'Your invoice')).toBe(false);
    expect(looksLikeBounce('asha@example.com', 'Undeliverable: hello')).toBe(false);
  });

  it('finds the recipient: Final-Recipient, then X-Failed-Recipients, then an address by a 5xx code', () => {
    expect(extractBouncedRecipient('Reporting-MTA: dns; mx.zoho.com\nFinal-Recipient: rfc822; Gone@Example.com\nAction: failed', '')).toBe(
      'gone@example.com',
    );
    expect(extractBouncedRecipient('X-Failed-Recipients: nobody@example.org\n', '')).toBe('nobody@example.org');
    expect(
      extractBouncedRecipient('This message was created automatically by mail delivery software.\n\nnobody@example.net\n550 5.1.1 User unknown', ''),
    ).toBe('nobody@example.net');
    expect(extractBouncedRecipient('', '<p>Delivery to <b>who@example.com</b> failed:</p><p>550 5.1.1 no such user</p>')).toBe('who@example.com');
    expect(extractBouncedRecipient('We could not deliver your message. Try again later.', '')).toBeNull();
  });

  it('never names the mailer daemon itself', () => {
    expect(extractBouncedRecipient('From: mailer-daemon@zoho.com\n550 rejected', '')).toBeNull();
  });
});

describe('recovery CSV', () => {
  const a = '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f';
  const b = '7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d';

  it('reads id/lead_id and email columns from a header row, in any order', () => {
    expect(parseRecoveryCsv(`email,name,id\nnew@x.io,Asha,${a}\n`)).toEqual([{ leadId: a, email: 'new@x.io' }]);
    expect(parseRecoveryCsv(`\uFEFFlead_id,email\r\n${b.toUpperCase()},"other@x.io"\r\n`)).toEqual([{ leadId: b, email: 'other@x.io' }]);
  });

  it('takes the first two columns when there is no header, and skips unusable rows', () => {
    expect(parseRecoveryCsv(`${a},one@x.io\n17,two@x.io\n${b},\n${b},"three@x.io",extra\n`)).toEqual([
      { leadId: a, email: 'one@x.io' },
      { leadId: b, email: 'three@x.io' },
    ]);
  });

  it('explains what is wrong with the file', () => {
    expect(() => parseRecoveryCsv('')).toThrow('Empty CSV');
    expect(() => parseRecoveryCsv(`id,address\n${a},x@y.io`)).toThrow('id and email columns');
    expect(() => parseRecoveryCsv('id,email\nnot-a-uuid,x@y.io')).toThrow('No valid id,email rows');
  });
});

describe('Leads page filters', () => {
  it('puts status and interest on the same enrollment when both are set', () => {
    const params: unknown[] = [];
    const sql = leadFilterSql({ status: 'contacted', interest: 'interested' }, params).join(' and ');
    expect(sql).toMatch(/x\.enrollment_status = \$1 and x\.interest_status = \$2/);
    expect(params).toEqual(['contacted', 'interested']);
  });

  it('reads invalid and replied as lead-level filters, and unset interest as no interest', () => {
    expect(leadFilterSql({ status: 'invalid' }, []).join()).toContain("l.verification_status = 'invalid'");
    expect(leadFilterSql({ status: 'replied' }, []).join()).toContain('mailcrm_lead_reply');
    expect(leadFilterSql({ interest: 'none' }, []).join()).toContain('x.interest_status is null');
    expect(leadFilterSql({ status: 'all', interest: 'all' }, [])).toEqual([]);
  });

  it('stacks bad-only with the others and escapes the search term', () => {
    const params: unknown[] = [];
    const conds = leadFilterSql({ badOnly: true, status: 'bounced', q: '50%_off' }, params);
    expect(conds).toHaveLength(3);
    expect(conds[0]).toContain("x.enrollment_status = 'bounced'");
    expect(params).toEqual(['bounced', '%50\\%\\_off%']);
  });
});
