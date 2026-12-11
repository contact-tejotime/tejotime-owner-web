import { afterEach, describe, expect, it } from 'vitest';
import {
  RenderContext,
  buildQuoteHtml,
  buildQuotePlain,
  decideFormat,
  formatAttributionDate,
  leadData,
  normalizeEmailHtml,
  preheaderHtml,
  renderTemplate,
  splitRandomOptions,
  stripHtmlDocumentWrapper,
  stripHtmlTags,
} from '../../src/modules/mailcrm/render';
import { injectTracking } from '../../src/modules/mailcrm/tracking';
import { checkCsvHeader, csvLine, emailProblem, exportFileName, readCsvLeads, sniffDelimiter } from '../../src/modules/mailcrm/csv';
import { detectProvider, providerFromMx, setMxLookupForTests } from '../../src/modules/mailcrm/mx';
import {
  mayReceiveSends,
  normalizeEnrollmentStatus,
  normalizeInterest,
  parseVerificationCell,
} from '../../src/modules/mailcrm/campaign-lead-status';
import { importJobParam } from '../../src/modules/mailcrm/campaign-leads.schemas';

/**
 * MailCRM content rules that need no database (docs/mailcrm.md): rendering, HTML clean-up,
 * follow-up quoting, tracking, CSV reading and provider detection. Expected values are Quickly's
 * (sender.py, email_html.py, tracking.py, csv_import.py, email_provider.py).
 */

const first = () => new RenderContext(() => 0);

describe('rendering', () => {
  const data = { name: 'Ada', email: 'ada@x.com', company: 'Acme' };

  it('fills variables and keeps unknown tokens with their braces', () => {
    expect(renderTemplate('Hi {{name}} at {{ company }}', data)).toBe('Hi Ada at Acme');
    expect(renderTemplate('{{missing}} and {{name}}', data)).toBe('{{missing}} and Ada');
    expect(renderTemplate('{{ note {{name}} }}', data)).toBe('{{ note Ada }}');
  });

  it('copies an unbalanced opener and still renders a later token', () => {
    expect(renderTemplate('{{ open {{name}}', data)).toBe('{{ open Ada');
  });

  it('random text: top-level pipes split, nested tokens survive, \\| is a literal pipe, empties drop', () => {
    expect(splitRandomOptions(' a | b {{x|y}} | c\\|d | ')).toEqual(['a', 'b {{x|y}}', 'c|d']);
    expect(renderTemplate('{{random: Hi {{name}} | Hey}}', data, first())).toBe('Hi Ada');
    expect(renderTemplate('{{RANDOM: x}}', data)).toBe('x');
    expect(renderTemplate('{{random: }}', data)).toBe('{{random: }}');
  });

  it('one context picks the same option everywhere in one email', () => {
    let n = 0;
    const ctx = new RenderContext(() => n++ % 2);
    const a = renderTemplate('{{random: one | two}}', data, ctx);
    const b = renderTemplate('{{random: one | two}}', data, ctx);
    expect(a).toBe(b);
  });

  it('lead data: custom fields win over name and email', () => {
    expect(leadData({ name: 'A', email: 'a@x', customData: { name: 'B', city: 'Pune' } })).toEqual({ name: 'B', email: 'a@x', city: 'Pune' });
  });

  it('nested random stops at depth 10 without looping', () => {
    let t = 'x';
    for (let i = 0; i < 15; i++) t = `{{random: ${t}}}`;
    expect(() => renderTemplate(t, data)).not.toThrow();
  });
});

describe('format, preheader and HTML clean-up', () => {
  const c = { sendAllAsText: false, sendFirstAsText: false, trackOpens: false, trackClicks: false };

  it('follows the campaign text settings, then tracking, then the step, then a guess', () => {
    expect(decideFormat({ ...c, sendAllAsText: true, trackOpens: true }, 2, true, '')).toEqual({
      isHtml: false,
      formatOverride: 'text_forced_tracking_disabled',
    });
    expect(decideFormat({ ...c, sendFirstAsText: true }, 0, true, '')).toEqual({ isHtml: false, formatOverride: null });
    expect(decideFormat({ ...c, sendFirstAsText: true }, 1, true, '')).toEqual({ isHtml: true, formatOverride: null });
    expect(decideFormat({ ...c, trackClicks: true }, 0, false, 'plain')).toEqual({ isHtml: true, formatOverride: 'tracking_upgraded_to_html' });
    expect(decideFormat(c, 0, null, '<p>hi</p>').isHtml).toBe(true);
    expect(decideFormat(c, 0, null, 'hi').isHtml).toBe(false);
  });

  it('inlines block styles once, leaves plain text and full documents alone', () => {
    const out = normalizeEmailHtml('<p>Hi</p><pre>x</pre>');
    expect(out.startsWith('<div data-email-normalized="1" style="font-family:Arial')).toBe(true);
    expect(out).toContain('<p style="margin:0;padding:0;">Hi</p>');
    expect(out).toContain('<pre style="background-color:#f0f0f0');
    expect(normalizeEmailHtml(out)).toBe(out);
    expect(normalizeEmailHtml('plain < text')).toBe('plain < text');
    expect(normalizeEmailHtml('<html><body>x</body></html>')).toBe('<html><body>x</body></html>');
  });

  it('merges an existing style attribute and ignores data-style', () => {
    expect(normalizeEmailHtml('<a href="h" style="color:red">x</a>')).toContain('style="color:red;color:#1155cc;text-decoration:underline;"');
    expect(normalizeEmailHtml('<p data-style="z">x</p>')).toContain('<p data-style="z" style="margin:0;padding:0;">');
  });

  it('preheader uses the hidden block', () => {
    expect(preheaderHtml('Soon')).toBe(
      '<div style="display:none !important; visibility:hidden; font-size:1px; overflow:hidden; max-height:0; mso-hide:all;">Soon</div>',
    );
  });

  it('plain text and document unwrapping', () => {
    expect(stripHtmlTags('<p>a &amp; b</p><br><div>c</div>')).toBe('a & b\n\nc');
    expect(stripHtmlDocumentWrapper('<div>pre</div><html><head><style>x</style></head><body><p>b</p></body></html>')).toBe('<div>pre</div>\n<p>b</p>');
    expect(stripHtmlDocumentWrapper('<p>frag</p>')).toBe('<p>frag</p>');
  });
});

describe('quoting the earlier email', () => {
  const at = new Date(Date.UTC(2026, 2, 4, 13, 18));

  it('dates like Gmail, with a narrow no-break space', () => {
    expect(formatAttributionDate(at)).toBe('Wed, Mar 4, 2026 at 1:18\u202fPM');
    expect(formatAttributionDate(new Date(Date.UTC(2026, 0, 1, 0, 5)))).toBe('Thu, Jan 1, 2026 at 12:05\u202fAM');
  });

  it('plain quote prefixes every line', () => {
    expect(buildQuotePlain('one\n\ntwo', 'Sam', 's@x.com', at)).toBe(
      '\n\nOn Wed, Mar 4, 2026 at 1:18\u202fPM Sam <s@x.com> wrote:\n> one\n>\n> two\n',
    );
  });

  it('HTML quote is the gmail_quote structure, escaped', () => {
    const q = buildQuoteHtml('<p>x</p>', 'A&B', 's@x.com', at);
    expect(q.startsWith('<br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On ')).toBe(true);
    expect(q).toContain('A&amp;B &lt;<a href="mailto:s@x.com">s@x.com</a>&gt; wrote:<br></div>');
    expect(q.endsWith('<p>x</p>\n</blockquote></div>')).toBe(true);
  });
});

describe('tracking', () => {
  const base = 'https://t.example.com/api/v1/public/mailcrm';

  it('rewrites absolute links, skips mailto and its own links, adds the pixel before </body>', () => {
    const html = '<body><a href="https://a.com/x">a</a> <a href="mailto:m@x">m</a> <a href="' + base + '/u/tok">u</a></body>';
    const r = injectTracking(html, base, { trackOpens: true, trackClicks: true, openToken: 'OT' });
    expect(r.links).toHaveLength(1);
    expect(r.links[0].url).toBe('https://a.com/x');
    expect(r.html).toContain(`href="${base}/c/${r.links[0].token}"`);
    expect(r.html).toContain('href="mailto:m@x"');
    expect(r.html).toContain(`href="${base}/u/tok"`);
    expect(r.html).toContain(`<img src="${base}/o/OT" width="1" height="1" alt="" />\n</body>`);
  });

  it('links bare URLs outside anchors and keeps trailing punctuation out', () => {
    const r = injectTracking('<p>See https://b.com/y. Or <a href="#">https://c.com</a></p>', base, {
      trackOpens: false,
      trackClicks: true,
      openToken: 'x',
    });
    expect(r.links.map((l) => l.url)).toEqual(['https://b.com/y']);
    expect(r.html).toContain(`<a href="${base}/c/${r.links[0].token}">https://b.com/y</a>.`);
    expect(r.html).toContain('<a href="#">https://c.com</a>');
  });

  it('opens only: the pixel goes at the end when there is no </body>', () => {
    const r = injectTracking('<p>x</p>', base, { trackOpens: true, trackClicks: false, openToken: 'Z' });
    expect(r.html).toBe(`<p>x</p>\n<img src="${base}/o/Z" width="1" height="1" alt="" />`);
  });
});

async function rows(text: string) {
  const out = [];
  for await (const r of readCsvLeads(Buffer.from(text, 'utf8'))) out.push(r);
  return out;
}

describe('CSV', () => {
  it('sniffs comma, semicolon and tab; one column is comma', () => {
    expect(sniffDelimiter('email;name\na@x;A')).toBe(';');
    expect(sniffDelimiter('email\tname\na@x\tA')).toBe('\t');
    expect(sniffDelimiter('email\na@x.com')).toBe(',');
    expect(sniffDelimiter('email,name,note\na@x,A,"x; y"')).toBe(',');
  });

  it('reads rows: email lowercased, values trimmed, other columns are custom fields, reserved ones are not', async () => {
    const r = await rows('\uFEFFEmail,Name,Company,status,Interest\n  ADA@X.COM , Ada , Acme ,contacted,interested\n\nb@x.com,,,,\n');
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ rowNum: 2, email: 'ada@x.com', name: 'Ada', customData: { Company: 'Acme' } });
    expect(r[0].cells.status).toBe('contacted');
    expect(r[1]).toMatchObject({ rowNum: 3, email: 'b@x.com', customData: {} });
  });

  it('needs an email column', async () => {
    await expect(rows('name\nAda\n')).rejects.toThrow("CSV must have an 'email' column");
    await expect(checkCsvHeader(Buffer.from(''))).rejects.toThrow('empty');
  });

  it('a row the parser cannot read is named by its number (the header is row 1)', async () => {
    await expect(rows('email,name\na@x.com,Ada\n"b@x.com,Bob\n')).rejects.toThrow(/^CSV could not be read at row 3: /);
  });

  it('address checks and CSV writing', () => {
    expect(emailProblem('')).toBe('empty');
    expect(emailProblem('nope')).toBe('invalid');
    expect(emailProblem(`${'a'.repeat(250)}@x.com`)).toBe('invalid'); // 256 characters; 255 is the most
    expect(emailProblem(`${'a'.repeat(249)}@x.com`)).toBeNull();
    expect(emailProblem('a\u0000b@x.com')).toBe('invalid'); // Postgres refuses a NUL byte
    expect(emailProblem('a@x.com')).toBeNull();
    expect(csvLine(['a', 'b,c', 'say "hi"', null, 3])).toBe('a,"b,c","say ""hi""",,3\r\n');
    expect(exportFileName('Q1 / outreach "big"')).toBe('leads_Q1___outreach__big_.csv');
  });

  it('a background import is followed by its job id, a number (mailcrm_job.id is a bigserial)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(importJobParam.safeParse({ id, jobId: '42' }).success).toBe(true);
    for (const jobId of [id, '0', '-1', '4.2', 'x', '1'.repeat(19)]) expect(importJobParam.safeParse({ id, jobId }).success).toBe(false);
  });
});

describe('mail provider from MX', () => {
  afterEach(() => setMxLookupForTests(null));

  it('first matching host wins; nothing known is Unknown', () => {
    expect(providerFromMx(['ASPMX.L.GOOGLE.COM.'])).toBe('Google Workspace');
    expect(providerFromMx(['x-com.mail.protection.outlook.com'])).toBe('Office 365');
    expect(providerFromMx(['mx.zoho.com'])).toBe('Zoho Mail');
    expect(providerFromMx(['mail.example.org'])).toBe('Unknown');
  });

  it('looks up MX by preference and caches per domain; a failed lookup is null and not cached', async () => {
    let calls = 0;
    setMxLookupForTests(async (d) => {
      calls++;
      if (d === 'down.test') throw new Error('SERVFAIL');
      return [
        { exchange: 'mx2.zoho.com', priority: 20 },
        { exchange: 'aspmx.l.google.com', priority: 10 },
      ];
    });
    expect(await detectProvider('a@co.test')).toBe('Google Workspace');
    expect(await detectProvider('b@CO.test')).toBe('Google Workspace');
    expect(calls).toBe(1);
    expect(await detectProvider('a@down.test')).toBeNull();
    expect(await detectProvider('b@down.test')).toBeNull();
    expect(calls).toBe(3);
    expect(await detectProvider('no-at-sign')).toBeNull();
  });
});

describe('enrollment rules', () => {
  const base = { enrollmentStatus: 'active', interestStatus: null, sendingPaused: false, verificationStatus: null };

  it('who can be sent to', () => {
    expect(mayReceiveSends(base)).toBe(true);
    expect(mayReceiveSends({ ...base, verificationStatus: 'risky' })).toBe(false);
    expect(mayReceiveSends({ ...base, verificationStatus: 'catch_all' })).toBe(true);
    expect(mayReceiveSends({ ...base, sendingPaused: true })).toBe(false);
    expect(mayReceiveSends({ ...base, enrollmentStatus: 'completed' })).toBe(false);
    expect(mayReceiveSends({ ...base, enrollmentStatus: 'needs_custom_email' })).toBe(true);
    expect(mayReceiveSends({ ...base, interestStatus: 'out_of_office' })).toBe(false);
    expect(mayReceiveSends({ ...base, interestStatus: 'interested' })).toBe(true);
  });

  it('normalising CSV / API values', () => {
    expect(normalizeEnrollmentStatus(' Contacted ')).toBe('contacted');
    expect(normalizeEnrollmentStatus('weird')).toBe('active');
    expect(normalizeInterest('none')).toBeNull();
    expect(normalizeInterest('Interested')).toBe('interested');
    expect(parseVerificationCell(undefined)).toBeUndefined();
    expect(parseVerificationCell('')).toBeNull();
    expect(parseVerificationCell('VALID')).toBe('valid');
    expect(parseVerificationCell('risky')).toBeUndefined();
  });
});
