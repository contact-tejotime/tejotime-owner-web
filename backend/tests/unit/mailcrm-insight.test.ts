import { describe, expect, it, vi } from 'vitest';
import { dailyQuery, leaderboardQuery, sentPageQuery, summaryQuery } from '../../src/modules/mailcrm/analytics.schemas';
import { rangeBounds, sentFilterSql } from '../../src/modules/mailcrm/analytics.service';
import * as pool from '../../src/db/pool';
import { emitMailcrmEvent, MAILCRM_EVENTS } from '../../src/modules/mailcrm/events';
import {
  buildNotification,
  categoryOf,
  dispatchNotification,
  emailBody,
  NOTIFICATION_CATEGORIES,
  notifies,
  plainText,
  SILENT_EVENTS,
} from '../../src/modules/mailcrm/notifications.service';
import { msUntilNextSweep } from '../../src/modules/mailcrm/retention';

// vi.mock is hoisted above the imports: the services load against this stand-in pool.
vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(),
  many: vi.fn(),
  one: vi.fn(),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn(), totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

/** Analytics, notifications, health and retention (docs/mailcrm.md §Insight), against Quickly's rules. */

const LEAD = '22222222-2222-4222-8222-222222222222';
const CAMPAIGN = '33333333-3333-4333-8333-333333333333';
const MAILBOX = '44444444-4444-4444-8444-444444444444';

describe('notification texts', () => {
  it("names the campaign of a sent email, or says 'a campaign' (Quickly's precedence bug fixed)", () => {
    const n = buildNotification('email.sent', { lead_email: 'asha@x.io', campaign_name: 'Spring', lead_id: LEAD, campaign_id: CAMPAIGN });
    expect(n.title).toBe('Email sent to asha@x.io');
    expect(n.message).toBe('An email was successfully sent to **asha@x.io** in **Spring**.');
    expect(n.leadId).toBe(LEAD);
    expect(n.campaignId).toBe(CAMPAIGN);
    expect(buildNotification('email.sent', { lead_email: 'asha@x.io' }).message).toContain('in **a campaign**');
  });

  it('names the lead by address on opens and clicks, not by id', () => {
    expect(buildNotification('email.opened', { lead_id: LEAD, lead_email: 'asha@x.io' }).title).toBe('Email opened by asha@x.io');
    expect(buildNotification('email.opened', { lead_id: LEAD }).title).toBe('Email opened by a lead');
    const click = buildNotification('email.clicked', { lead_email: 'asha@x.io', original_url: 'https://e.com/p' });
    expect(click.title).toBe('Link clicked by asha@x.io');
    expect(click.message).toBe('A lead clicked a link: https://e.com/p');
  });

  it('reads either spelling of a status change (Quickly read keys no sender filled)', () => {
    expect(buildNotification('lead.status_changed', { lead_email: 'a@x.io', old_enrollment_status: 'active', new_enrollment_status: 'bounced' }).message).toBe(
      '**a@x.io** status changed from *active* to *bounced*.',
    );
    expect(buildNotification('lead.status_changed', { lead_email: 'a@x.io', old_status: 'contacted', new_status: 'unsubscribed' }).message).toContain(
      'from *contacted* to *unsubscribed*',
    );
    expect(buildNotification('lead.status_changed', {}).message).toBe('**?** status changed from *—* to *—*.');
  });

  it('gives a verification change its own text, not an AI label', () => {
    const n = buildNotification('lead.verification_changed', { lead_email: 'a@x.io', old_status: 'pending', new_status: 'invalid' });
    expect(n.title).toBe('Email check changed — a@x.io');
    expect(n.message).toBe('The address check for **a@x.io** changed from *pending* to *invalid*.');
  });

  it('names who replied, with the name when there is one', () => {
    expect(buildNotification('lead.replied', { lead_email: 'a@x.io', lead_name: 'Asha' }).title).toBe('Reply received from Asha (a@x.io)');
    expect(buildNotification('lead.replied', { lead_email: 'a@x.io' }).title).toBe('Reply received from a@x.io');
  });

  it('reads AI labels as a classification', () => {
    const n = buildNotification('lead.not_interested', { lead_email: 'a@x.io' });
    expect(n.title).toBe('Lead classified as Not Interested — a@x.io');
    expect(n.message).toBe("AI classified **a@x.io**'s reply as *Not Interested*.");
    expect(buildNotification('lead.out_of_office', { lead_email: 'a@x.io' }).title).toBe('Lead classified as Out Of Office — a@x.io');
  });

  it('tells an SMTP login failure from an IMAP one, and points at MAILCRM_MAILBOXES', () => {
    const smtp = buildNotification('token_expired', { inbox_email: 'support@x.io', inbox_id: MAILBOX, error_type: 'smtp_auth_failed', provider: 'smtp' });
    expect(smtp.title).toBe('SMTP authentication failed — support@x.io');
    expect(smtp.message).toContain('MAILCRM_MAILBOXES');
    expect(smtp.mailboxId).toBe(MAILBOX);
    expect(buildNotification('token_expired', { inbox_email: 'support@x.io', error_type: 'imap_auth_failed' }).title).toBe('IMAP authentication failed — support@x.io');
    expect(buildNotification('token_expired', { inbox_email: 'support@x.io', error_type: 'imap_sync_failed' }).title).toBe('Mailbox sync failed — support@x.io');
    expect(buildNotification('daily_limit', {}).title).toBe('Daily limit hit — a mailbox');
  });

  it('reports a failing mailbox with its streak and last error', () => {
    const n = buildNotification('inbox.send_failing', { inbox_email: 's@x.io', consecutive_failures: 3, last_send_error: 'Connection refused' });
    expect(n.title).toBe('Sending is failing — s@x.io');
    expect(n.message).toContain('failed to send 3 time(s) in a row');
    expect(n.message).toContain('*Connection refused*');
  });

  it('has a fallback for an event without a text', () => {
    expect(buildNotification('something.new', { timestamp: 'T' }).title).toBe('MailCRM notification — something.new');
  });

  it('gives every event a non-empty title', () => {
    for (const e of MAILCRM_EVENTS) expect(buildNotification(e, {}).title.length).toBeGreaterThan(3);
  });
});

describe('notification categories', () => {
  it('puts each of the 18 events in exactly one category', () => {
    const all = Object.values(NOTIFICATION_CATEGORIES).flat();
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...MAILCRM_EVENTS].sort());
    expect(categoryOf('email.bounced')).toBe('email');
    expect(categoryOf('lead.verification_changed')).toBe('lead');
    expect(categoryOf('feature.error')).toBe('system');
    expect(categoryOf('lead.future_label')).toBe('lead');
    expect(categoryOf('other')).toBeNull();
  });
});

describe('a sent email makes no notification (owner, 2026-12-11)', () => {
  const one = vi.mocked(pool.one);
  const many = vi.mocked(pool.many);
  const queued = () => one.mock.calls.filter(([sql, params]) => String(sql).includes('insert into mailcrm_job') && (params as unknown[])[0] === 'notification_dispatch');
  const payloadOf = (call: unknown[]) => JSON.parse(String((call[1] as unknown[])[1])) as { event: string };

  it('only email.sent is silent; every other event still notifies', () => {
    expect(SILENT_EVENTS).toEqual(['email.sent']);
    expect(notifies('email.sent')).toBe(false);
    for (const e of MAILCRM_EVENTS.filter((x) => x !== 'email.sent')) expect(notifies(e)).toBe(true);
  });

  it('queues no notification job for email.sent, but does for an open', async () => {
    one.mockReset();
    one.mockResolvedValue({ id: 'job-1' } as never);
    await emitMailcrmEvent('email.sent', { lead_email: 'a@x.io', campaign_id: CAMPAIGN });
    expect(queued()).toHaveLength(0);
    await emitMailcrmEvent('email.opened', { lead_email: 'a@x.io', campaign_id: CAMPAIGN });
    expect(queued().map(payloadOf).map((p) => p.event)).toEqual(['email.opened']);
    one.mockReset();
  });

  it('a job queued before the change writes nothing for email.sent', async () => {
    many.mockReset();
    expect(await dispatchNotification('email.sent', { lead_email: 'a@x.io' })).toEqual({ inApp: 0, emailed: 0 });
    expect(many).not.toHaveBeenCalled();
    expect(pool.transaction).not.toHaveBeenCalled();
  });
});

describe('notification e-mails', () => {
  const n = buildNotification('email.sent', { lead_email: 'a@x.io', campaign_name: 'Spring', lead_id: LEAD, campaign_id: CAMPAIGN });

  it('are plain text: the bold and italic marks come off', () => {
    expect(plainText('**a@x.io** changed from *active* to *bounced*.')).toBe('a@x.io changed from active to bounced.');
  });

  it('link into the panel when MAILCRM_PANEL_URL is set', () => {
    const body = emailBody(n, 'https://admin.example.com/');
    expect(body).toBe(
      'An email was successfully sent to a@x.io in Spring.\n\n—\n' +
        'View in MailCRM: https://admin.example.com/mailcrm/notifications\n' +
        `View lead: https://admin.example.com/mailcrm/leads/${LEAD}\n` +
        `View campaign: https://admin.example.com/mailcrm/campaigns/${CAMPAIGN}\n`,
    );
  });

  it('say where to look when it is not', () => {
    expect(emailBody(n, undefined)).toBe('An email was successfully sent to a@x.io in Spring.\n\n—\nOpen MailCRM → Notifications in the admin panel to see it.\n');
  });
});

describe('analytics ranges', () => {
  it("cuts days at the owner's midnight, not UTC's (fix)", () => {
    const b = rangeBounds('2026-12-08', '2026-12-09', 'Asia/Kolkata');
    expect(b.start.toISOString()).toBe('2026-12-07T18:30:00.000Z');
    expect(b.end.toISOString()).toBe('2026-12-09T18:30:00.000Z');
    expect(rangeBounds('2026-12-08', '2026-12-08', 'UTC').end.toISOString()).toBe('2026-12-09T00:00:00.000Z');
  });

  it('defaults to DEFAULT_TIMEZONE', () => {
    expect(rangeBounds('2026-12-08', '2026-12-08').tz).toBe(process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata');
  });

  it('crosses a daylight-saving change on the right hour', () => {
    // New York moved its clocks back on 1 Nov 2026: that day has 25 hours.
    const b = rangeBounds('2026-11-01', '2026-11-01', 'America/New_York');
    expect(b.start.toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-11-02T05:00:00.000Z');
  });
});

describe('analytics query rules', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

  it('wants dates in order', () => {
    expect(summaryQuery.safeParse({ startDate: '2026-12-09', endDate: '2026-12-08' }).success).toBe(false);
    expect(summaryQuery.safeParse({ startDate: '2026-12-08', endDate: '2026-12-08' }).success).toBe(true);
    expect(summaryQuery.safeParse({ startDate: '2026-12-8', endDate: '2026-12-09' }).success).toBe(false);
  });

  it('takes campaign ids repeated or comma-separated; the summary caps them at 50', () => {
    expect(summaryQuery.parse({ startDate: '2026-12-01', endDate: '2026-12-02', campaignId: ids(2).join(',') }).campaignId).toEqual(ids(2));
    expect(summaryQuery.parse({ startDate: '2026-12-01', endDate: '2026-12-02', campaignId: ids(2) }).campaignId).toEqual(ids(2));
    expect(summaryQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', campaignId: ids(51) }).success).toBe(false);
    expect(dailyQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', campaignId: ids(51) }).success).toBe(true);
    expect(summaryQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', campaignId: 'not-a-uuid' }).success).toBe(false);
  });

  it('accepts only real time zones', () => {
    expect(summaryQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', tz: 'Asia/Kolkata' }).success).toBe(true);
    expect(summaryQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', tz: 'Mars/Phobos' }).success).toBe(false);
  });

  it('pages the campaign table and the sent emails within limits', () => {
    const lb = leaderboardQuery.parse({ startDate: '2026-12-01', endDate: '2026-12-02' });
    expect(lb).toMatchObject({ page: 1, pageSize: 50, sort: 'sent' });
    expect(leaderboardQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', pageSize: '201' }).success).toBe(false);
    expect(leaderboardQuery.safeParse({ startDate: '2026-12-01', endDate: '2026-12-02', sort: 'opens' }).success).toBe(false);
    expect(sentPageQuery.parse({})).toMatchObject({ page: 1, pageSize: 100, filter: 'all', leadEmail: '' });
    expect(sentPageQuery.safeParse({ pageSize: '501' }).success).toBe(false);
  });

  it("maps the Sent emails pills to Quickly's filters", () => {
    expect(sentFilterSql('all')).toBeNull();
    expect(sentFilterSql('opened')).toBe('e.opened');
    expect(sentFilterSql('not_opened')).toBe('not e.opened');
    expect(sentFilterSql('clicked')).toBe('e.clicked');
    expect(sentFilterSql('replied')).toContain('mailcrm_lead_reply');
    expect(sentFilterSql('interested')).toBe(`cl.interest_status = 'interested'`);
    expect(sentFilterSql('bounced')).toBe(`cl.enrollment_status = 'bounced'`);
    expect(sentFilterSql('unsubscribed')).toBe(`cl.enrollment_status = 'unsubscribed'`);
  });
});

describe('retention schedule', () => {
  it('runs at 03:15 on the owner clock: later today, or tomorrow once it has passed', () => {
    // 02:30 in India → 45 minutes.
    expect(msUntilNextSweep(new Date('2026-12-10T21:00:00Z'), 'Asia/Kolkata')).toBe(45 * 60_000);
    // 03:30 in India → 23 h 45 min.
    expect(msUntilNextSweep(new Date('2026-12-10T22:00:00Z'), 'Asia/Kolkata')).toBe((23 * 60 + 45) * 60_000);
    // Exactly 03:15 → the next day, never 0.
    expect(msUntilNextSweep(new Date('2026-12-10T21:45:00Z'), 'Asia/Kolkata')).toBe(24 * 3_600_000);
  });
});
