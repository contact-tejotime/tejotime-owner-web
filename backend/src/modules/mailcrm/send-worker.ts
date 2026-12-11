import { randomBytes, randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import { logger } from '../../config/logger';
import { exec, many, transaction } from '../../db/pool';
import { newMessageId } from '../../integrations/mail/mime';
import { isMailSendError } from '../../integrations/mail/types';
import { mayReceiveSends } from './campaign-lead-status';
import type { CampaignRow } from './campaigns.service';
import { trackingBaseFor } from './config';
import { beaconCredsOf, registerBeaconItems, reportSendRegistrationFailure, sendItems, type BeaconCreds, type BeaconItem } from './beacon';
import { inAuthCooldown, smtpCredentials } from './credentials';
import { emitMailcrmEvent, type MailcrmEvent } from './events';
import { onMailcrmLifecycle } from './lifecycle';
import { parseTime } from './queue/placement';
import { effectiveDailyLimit } from './ramp';
import {
  RenderContext,
  buildQuoteHtml,
  buildQuotePlain,
  decideFormat,
  leadData,
  normalizeEmailHtml,
  plainToQuotedHtml,
  preheaderHtml,
  renderTemplate,
  stripHtmlTags,
} from './render';
import {
  activeHook,
  askAndRecord,
  cachedDecision,
  decisionSummary,
  hookChecksStep,
  type HookCampaign,
  type HookConfig,
  type HookDecision,
  type HookLead,
} from './pre-send-hook';
import { recordLeadReply } from './replies';
import { getSetting, SETTING } from './settings.service';
import { isValidTimeZone, mailcrmNow, wallClock } from './time';
import { injectTracking } from './tracking';
import { SMTP_FAILURE_NOTIFY_THRESHOLD, sendFromMailbox } from './transport';

/**
 * The sender (docs/mailcrm.md §Sending): a port of Quickly's slot scan and send_slot_job (jobs.py).
 *
 * Every minute the scan picks the slots due in the next 60 s (upcoming first, then a rotating share
 * of overdue ones, 500 at most) and starts one timer per slot, so each email leaves at its planned
 * second. When a timer fires the slot waits for its mailbox (one send at a time per mailbox, in this
 * process and, through an advisory lock, across processes) and for one of 8 send places, then goes
 * through the checks below, in Quickly's order. A check that says "not now" keeps the slot for a
 * later scan; one that says "never" deletes it.
 *
 *   1. mailbox paused, or refused its password in the last 15 minutes  → keep
 *   2. campaign paused                                                → keep
 *   3. the lead can't be sent to (verification, status, interest, a pause) → drop
 *   4. outside the campaign's days and hours                          → keep
 *   5. the mailbox's daily limit reached (UTC day)                    → keep, `daily_limit`
 *   6. less than the mailbox's wait since its last send (20 s slack)  → keep, `rate_limit`
 *   7. stop on reply and the lead replied                             → drop
 *   8. the mailbox has no password in MAILCRM_MAILBOXES               → keep
 *   9. the pre-send hook (pre-send-hook.ts), when one is set and not in test mode:
 *      allow → send; hold (or no answer with on-error "hold") → keep; deny → pause the lead, drop
 *
 * The hook is asked OUTSIDE the transaction (it may take 3 s): the first pass returns "ask the
 * hook", the answer is kept on the lead, and a second pass runs every check again with it.
 *
 * The email is built and its log row written and COMMITTED before the network call, so the row
 * counts against the limit and gap for any other sender; the outcome is written after. A transient
 * failure removes the row and keeps the slot; a bounce marks the enrollment bounced; a refused
 * password pauses the mailbox.
 *
 * Not in Quickly, on purpose:
 *  - A step that already has a log row is never sent again (its slot is dropped). That covers a send
 *    interrupted by a restart, whose outcome is unknown, and a rebuild racing a send.
 *  - Test mode never delivers: every send is simulated (Quickly delivered when the mailbox had a
 *    password, despite "simulate sends" in its own README).
 *  - `daily_limit` fires once per mailbox per day, not once per slot it holds back.
 *  - Events go out after the commit they describe.
 */

const SCAN_EVERY_MS = 60_000;
const LOOKAHEAD_MS = 60_000;
const SCAN_BATCH = 500;
const MAX_CONCURRENT_SENDS = 8;
const GAP_SLACK_MS = 20_000;
const INTERRUPTED_AFTER_MS = 10 * 60_000;

type Db = PoolClient;
type Emit = [MailcrmEvent, Record<string, unknown>];

interface SlotRow {
  id: string;
  campaign_id: string;
  campaign_lead_id: string;
  step_position: number;
  mailbox_id: string;
  variant_id: string | null;
}

interface MailboxRow {
  id: string;
  email: string;
  display_name: string;
  signature: string;
  detached: boolean;
  paused: boolean;
  max_per_day: number;
  wait_minutes: number;
  ramp_up_enabled: boolean;
  ramp_up_start: number;
  ramp_up_step: number;
  ramp_up_started_at: Date | null;
  ramp_up_paused_at: Date | null;
  created_at: Date;
  tracking_domain: string | null;
  beacon_inbox_id: string;
  beacon_connected: boolean;
  beacon_base_url: string | null;
  beacon_setup_token_sealed: string | null;
}

interface EnrollmentRow {
  id: string;
  lead_id: string;
  enrollment_status: string;
  interest_status: string | null;
  sending_paused: boolean;
  email: string;
  name: string;
  custom_data: Record<string, unknown>;
  verification_status: string | null;
  pre_send_check: unknown;
}

interface StepRow {
  id: string;
  position: number;
  subject: string | null;
  body: string;
  is_html: boolean | null;
  preview_text: string | null;
  sequence_type: string;
  fallback_subject: string | null;
  fallback_body: string | null;
}

export type SendSlotResult =
  | 'missing'
  | 'kept:mailbox_paused'
  | 'kept:campaign_paused'
  | 'kept:outside_window'
  | 'kept:daily_limit'
  | 'kept:rate_limit'
  | 'kept:no_credentials'
  | 'kept:hook_hold'
  | 'kept:beacon_failed'
  | 'dropped:not_sendable'
  | 'dropped:already_sent'
  | 'dropped:replied'
  | 'dropped:hook_denied'
  | 'sent'
  | 'simulated'
  | 'bounced'
  | 'auth_failed'
  | 'transient';

interface Ready {
  slot: SlotRow;
  campaign: CampaignRow;
  mailbox: MailboxRow;
  lead: EnrollmentRow;
  step: StepRow;
  stepCount: number;
  logId: string;
  subject: string;
  body: string;
  isHtml: boolean;
  fromName: string;
  inReplyTo: string | null;
  references: string[];
  prevThreadId: string | null;
  unsubscribeUrl: string | null;
  oneClick: boolean;
  simulate: boolean;
  /**
   * The mailbox's links go through a Beacon relay: this email's links, to register before it is
   * sent. `creds` is null when the relay's address or token can no longer be read.
   */
  beacon: { creds: BeaconCreds | null; items: BeaconItem[] } | null;
}

type Prepared =
  | { kind: 'done'; result: SendSlotResult; events: Emit[] }
  | { kind: 'ready'; ready: Ready }
  | { kind: 'ask_hook'; lead: HookLead; campaign: HookCampaign };

/** The hook to consult, and the answer it just gave for this lead (the second pass). */
interface HookGate {
  config: HookConfig;
  fresh?: { leadId: string; decision: HookDecision };
}

const done = (result: SendSlotResult, events: Emit[] = []): Prepared => ({ kind: 'done', result, events });

// `daily_limit` once per mailbox per UTC day.
const dailyLimitAnnounced = new Map<string, string>();
// Transient failures in a row per mailbox, for `inbox.send_failing` (Quickly kept this in memory too).
const failureRun = new Map<string, number>();

const rampOf = (m: MailboxRow) => ({
  maxPerDay: m.max_per_day,
  rampUpEnabled: m.ramp_up_enabled,
  rampUpStart: m.ramp_up_start,
  rampUpStep: m.ramp_up_step,
  rampUpStartedAt: m.ramp_up_started_at,
  rampUpPausedAt: m.ramp_up_paused_at,
  paused: m.paused,
  createdAt: m.created_at,
});

/** The checks, the email and its log row, in one transaction holding the mailbox's send lock. */
async function prepare(db: Db, slotId: string, now: Date, testMode: boolean, hook: HookGate | null): Promise<Prepared> {
  // Skip a slot another sender (or a rebuild) holds: it is being dealt with.
  const slot = (
    await db.query<SlotRow>(
      `select id, campaign_id, campaign_lead_id, step_position, mailbox_id, variant_id
         from mailcrm_queue_slot where id = $1 for update skip locked`,
      [slotId],
    )
  ).rows[0];
  if (!slot) return done('missing');
  await db.query(`select pg_advisory_xact_lock(hashtext($1))`, [`mailcrm:send_mailbox:${slot.mailbox_id}`]);

  const mailbox = (await db.query<MailboxRow>('select * from mailcrm_mailbox where id = $1', [slot.mailbox_id])).rows[0];
  const campaign = (await db.query<CampaignRow>('select * from mailcrm_campaign where id = $1', [slot.campaign_id])).rows[0];
  const lead = (
    await db.query<EnrollmentRow>(
      `select cl.id, cl.lead_id, cl.enrollment_status, cl.interest_status, cl.sending_paused,
              l.email, l.name, l.custom_data, l.verification_status, l.pre_send_check
         from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where cl.id = $1`,
      [slot.campaign_lead_id],
    )
  ).rows[0];
  const step = (
    await db.query<StepRow>('select * from mailcrm_step where campaign_id = $1 and position = $2', [slot.campaign_id, slot.step_position])
  ).rows[0];
  // A step deleted since planning: the rebuild the delete asked for drops the slot.
  if (!mailbox || !campaign || !lead || !step) return done('missing');

  const dropSlot = async (result: SendSlotResult) => {
    await db.query('delete from mailcrm_queue_slot where id = $1', [slot.id]);
    return done(result);
  };

  // 1–3
  if (mailbox.paused || mailbox.detached || inAuthCooldown(mailbox.id)) return done('kept:mailbox_paused');
  if (campaign.paused) return done('kept:campaign_paused');
  if (
    !mayReceiveSends({
      enrollmentStatus: lead.enrollment_status,
      interestStatus: lead.interest_status,
      sendingPaused: lead.sending_paused,
      verificationStatus: lead.verification_status,
    })
  ) {
    return dropSlot('dropped:not_sendable');
  }
  const already = await db.query('select 1 from mailcrm_email_log where campaign_id = $1 and lead_id = $2 and step_position = $3 limit 1', [
    campaign.id,
    lead.lead_id,
    slot.step_position,
  ]);
  if (already.rowCount) return dropSlot('dropped:already_sent');

  // 4. The window, inclusive at both ends, in the campaign's clock.
  const tz = campaign.timezone && isValidTimeZone(campaign.timezone) ? campaign.timezone : 'UTC';
  const local = wallClock(now, tz);
  if (
    !campaign.sending_days.includes(local.weekday) ||
    local.seconds < parseTime(campaign.sending_hours_start) * 60 ||
    local.seconds > parseTime(campaign.sending_hours_end) * 60
  ) {
    return done('kept:outside_window');
  }

  // 5. Daily limit, counted on the UTC day as Quickly does.
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const sentToday = Number(
    (
      await db.query<{ n: string }>('select count(*) as n from mailcrm_email_log where mailbox_id = $1 and sent_at >= $2 and sent_at < $3', [
        mailbox.id,
        dayStart,
        dayEnd,
      ])
    ).rows[0]?.n ?? 0,
  );
  if (sentToday >= effectiveDailyLimit(rampOf(mailbox), now)) {
    const day = dayStart.toISOString().slice(0, 10);
    const events: Emit[] = [];
    if (dailyLimitAnnounced.get(mailbox.id) !== day) {
      dailyLimitAnnounced.set(mailbox.id, day);
      events.push(['daily_limit', { inbox_id: mailbox.id, inbox_email: mailbox.email, date: day }]);
    }
    return done('kept:daily_limit', events);
  }

  // 6. The gap since this mailbox's last send.
  const lastSent = (await db.query<{ at: Date | null }>('select max(sent_at) as at from mailcrm_email_log where mailbox_id = $1', [mailbox.id]))
    .rows[0]?.at;
  if (lastSent && now.getTime() - lastSent.getTime() + GAP_SLACK_MS < mailbox.wait_minutes * 60_000) {
    return done('kept:rate_limit', [
      [
        'rate_limit',
        { inbox_id: mailbox.id, inbox_email: mailbox.email, last_sent: lastSent.toISOString(), now: now.toISOString(), wait_minutes: mailbox.wait_minutes },
      ],
    ]);
  }

  // 7
  if (campaign.stop_on_reply) {
    const replied = await db.query('select 1 from mailcrm_lead_reply where lead_id = $1 and campaign_id = $2 limit 1', [lead.lead_id, campaign.id]);
    if (replied.rowCount) return dropSlot('dropped:replied');
  }

  // 8
  if (!testMode && !smtpCredentials(mailbox)) {
    logger.warn({ mailboxId: mailbox.id }, 'MailCRM mailbox has no password in MAILCRM_MAILBOXES; slot kept');
    return done('kept:no_credentials');
  }

  // 9. The pre-send hook (off unless set; the caller passes none in test mode).
  if (hook && hookChecksStep(hook.config, slot.step_position)) {
    const answer = hook.fresh?.leadId === lead.lead_id ? hook.fresh.decision : cachedDecision(lead.pre_send_check, hook.config, now);
    if (!answer) {
      return {
        kind: 'ask_hook',
        lead: { id: lead.lead_id, email: lead.email, name: lead.name, custom_data: lead.custom_data },
        campaign: { id: campaign.id, name: campaign.name },
      };
    }
    if (answer.decision === 'error') {
      if (hook.config.onError === 'hold') {
        logger.warn({ slotId: slot.id, leadId: lead.lead_id, err: answer.error }, 'MailCRM pre-send hook unavailable; slot kept');
        return done('kept:hook_hold');
      }
      logger.warn({ slotId: slot.id, leadId: lead.lead_id, err: answer.error }, 'MailCRM pre-send hook unavailable; sending anyway');
    } else if (answer.decision === 'hold') {
      return done('kept:hook_hold');
    } else if (answer.decision === 'deny') {
      logger.warn({ campaignLeadId: lead.id, summary: decisionSummary(answer) }, 'MailCRM pre-send hook denied a lead; enrollment paused');
      await db.query('update mailcrm_campaign_lead set sending_paused = true, updated_at = now() where id = $1', [lead.id]);
      await db.query('delete from mailcrm_queue_slot where campaign_lead_id = $1', [lead.id]);
      return done('dropped:hook_denied', [
        [
          'lead.status_changed',
          {
            lead_id: lead.lead_id,
            lead_email: lead.email,
            campaign_id: campaign.id,
            old_status: 'active',
            new_status: 'paused',
            old_enrollment_status: lead.enrollment_status,
            new_enrollment_status: lead.enrollment_status,
            sending_paused: true,
            reason: `Pre-send hook: ${decisionSummary(answer)}`,
            pre_send_decision: answer.decision,
            pre_send_reference: answer.reference,
          },
        ],
      ]);
    }
  }

  // ---- The copy: variant, or the lead's own copy for a personalized step ----
  let subject: string = step.subject ?? '';
  let body: string = step.body ?? '';
  let stepIsHtml: boolean | null = step.is_html;
  let previewText: string | null = step.preview_text;
  let variantId: string | null = null;
  if (step.sequence_type !== 'personalized') {
    const variants = (
      await db.query<{ id: string; subject: string | null; body: string; is_html: boolean | null; preview_text: string | null }>(
        'select id, subject, body, is_html, preview_text from mailcrm_step_variant where step_id = $1 and enabled order by created_at, id',
        [step.id],
      )
    ).rows;
    if (variants.length) {
      // The variant picked when the slot was planned, if still on; else a fresh pick.
      let chosen = slot.variant_id ? variants.find((v) => v.id === slot.variant_id) : undefined;
      if (!chosen) chosen = [undefined, ...variants][randomInt(variants.length + 1)];
      if (chosen) {
        variantId = chosen.id;
        if (chosen.subject !== null) subject = chosen.subject;
        if (chosen.body) body = chosen.body;
        if (chosen.is_html !== null) stepIsHtml = chosen.is_html;
        if (chosen.preview_text !== null) previewText = chosen.preview_text;
      }
    }
  } else {
    const own = (
      await db.query<{ subject: string | null; body: string | null; is_html: boolean | null }>(
        'select subject, body, is_html from mailcrm_custom_email where campaign_lead_id = $1 and step_id = $2',
        [lead.id, step.id],
      )
    ).rows[0];
    subject = own?.subject ?? (step.fallback_subject || subject);
    body = own?.body ?? (step.fallback_body || body);
    if (own && own.is_html !== null) stepIsHtml = own.is_html;
  }

  // ---- Threading: a step with no subject replies in the thread of the earlier ones ----
  const ctx = new RenderContext();
  const vars = leadData({ name: lead.name, email: lead.email, customData: lead.custom_data });
  if (mailbox.signature && !Object.prototype.hasOwnProperty.call(vars, 'signature')) vars.signature = mailbox.signature;

  let inReplyTo: string | null = null;
  let references: string[] = [];
  let prevThreadId: string | null = null;
  let prevHtml = '';
  let prevPlain = '';
  let prevSentAt: Date | null = null;
  if (subject.trim() === '') {
    const logs = (
      await db.query<{ message_id: string; thread_id: string | null; subject: string; body: string; is_html: boolean; sent_at: Date }>(
        `select message_id, thread_id, subject, body, is_html, sent_at from mailcrm_email_log
          where lead_id = $1 and campaign_id = $2 and message_id <> '' order by sent_at, id`,
        [lead.lead_id, campaign.id],
      )
    ).rows;
    const last = logs[logs.length - 1];
    if (last) {
      inReplyTo = last.message_id;
      references = logs.map((l) => l.message_id);
      prevThreadId = last.thread_id;
      if (prevThreadId) {
        // A thread another campaign also wrote into must not be reused (Quickly's cross-campaign guard).
        const shared = await db.query('select 1 from mailcrm_email_log where lead_id = $1 and thread_id = $2 and campaign_id <> $3 limit 1', [
          lead.lead_id,
          prevThreadId,
          campaign.id,
        ]);
        if (shared.rowCount) prevThreadId = null;
      }
      const first = logs.find((l) => l.subject.trim() && l.subject !== '(no subject)');
      subject = first ? (first.subject.toLowerCase().startsWith('re: ') ? first.subject : `Re: ${first.subject}`) : '(no subject)';
      prevSentAt = last.sent_at;
      if (last.is_html) prevHtml = last.body;
      else prevPlain = last.body;
    } else {
      subject = '(no subject)';
    }
  } else {
    subject = subject.trim();
  }
  subject = renderTemplate(subject, vars, ctx);

  const { isHtml, formatOverride } = decideFormat(
    {
      sendAllAsText: campaign.send_all_as_text,
      sendFirstAsText: campaign.send_first_as_text,
      trackOpens: campaign.track_opens,
      trackClicks: campaign.track_clicks,
    },
    slot.step_position,
    stepIsHtml,
    body,
  );

  // One unsubscribe link per lead and campaign, made on its first send.
  await db.query(
    `insert into mailcrm_unsub_token (token, lead_id, campaign_id) values ($1, $2, $3) on conflict (lead_id, campaign_id) do nothing`,
    [randomBytes(32).toString('base64url'), lead.lead_id, campaign.id],
  );
  const token = (
    await db.query<{ token: string }>('select token from mailcrm_unsub_token where lead_id = $1 and campaign_id = $2', [lead.lead_id, campaign.id])
  ).rows[0]!.token;
  const base = trackingBaseFor(mailbox);
  const unsubscribeUrl = `${base}/u/${token}`;
  const data = { ...vars, unsubscribe_link: unsubscribeUrl };

  let rendered = renderTemplate(body, data, ctx);
  if (isHtml) rendered = normalizeEmailHtml(rendered);
  const loggedBody = rendered;
  let sendBody = rendered;
  if (isHtml && previewText) sendBody = preheaderHtml(renderTemplate(previewText, data, ctx)) + sendBody;
  const fromName = renderTemplate(mailbox.display_name || '', data, ctx);

  const log = (
    await db.query<{ id: string; open_token: string }>(
      `insert into mailcrm_email_log
         (campaign_id, lead_id, mailbox_id, step_id, step_position, variant_id, subject, body, is_html, format_override, message_id, thread_id, sent_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '', $11, $12)
       returning id, open_token`,
      [campaign.id, lead.lead_id, mailbox.id, step.id, slot.step_position, variantId, subject, loggedBody, isHtml, formatOverride, prevThreadId, now],
    )
  ).rows[0]!;

  let trackedLinks: { token: string; url: string }[] = [];
  if (isHtml && (campaign.track_opens || campaign.track_clicks)) {
    const tracked = injectTracking(sendBody, base, { trackOpens: campaign.track_opens, trackClicks: campaign.track_clicks, openToken: log.open_token });
    sendBody = tracked.html;
    trackedLinks = tracked.links;
    if (tracked.links.length) {
      await db.query(
        `insert into mailcrm_tracked_link (token, email_log_id, original_url)
         select t, $1, u from unnest($2::text[], $3::text[]) as x(t, u)`,
        [log.id, tracked.links.map((l) => l.token), tracked.links.map((l) => l.url)],
      );
    }
  }

  // The earlier email, quoted below — after tracking, so its links are not tracked again.
  if (prevSentAt && (prevHtml || prevPlain)) {
    const quoteName = renderTemplate(mailbox.display_name || mailbox.email, data, ctx);
    if (isHtml) {
      sendBody += buildQuoteHtml(prevHtml || plainToQuotedHtml(prevPlain), quoteName, mailbox.email, prevSentAt);
    } else {
      const plain = prevPlain || stripHtmlTags(prevHtml);
      if (plain) sendBody += buildQuotePlain(plain, quoteName, mailbox.email, prevSentAt);
    }
  }

  const stepCount = Number(
    (await db.query<{ n: string }>('select count(*) as n from mailcrm_step where campaign_id = $1', [campaign.id])).rows[0]?.n ?? 0,
  );
  return {
    kind: 'ready',
    ready: {
      slot,
      campaign,
      mailbox,
      lead,
      step,
      stepCount,
      logId: log.id,
      subject,
      body: sendBody,
      isHtml,
      fromName,
      inReplyTo,
      references,
      prevThreadId,
      unsubscribeUrl: campaign.add_unsubscribe_header ? unsubscribeUrl : null,
      oneClick: campaign.add_one_click_unsubscribe,
      simulate: testMode,
      beacon: mailbox.beacon_connected
        ? { creds: beaconCredsOf(mailbox), items: sendItems(Number(mailbox.beacon_inbox_id), log.open_token, trackedLinks, token) }
        : null,
    },
  };
}

/** After a send: the hooks other parts of MailCRM add (the Unibox mirror). */
export interface SentMail {
  mailboxId: string;
  leadId: string;
  leadEmail: string;
  campaignId: string;
  subject: string;
  body: string;
  isHtml: boolean;
  messageId: string;
  threadId: string | null;
  inReplyTo: string | null;
  references: string[];
  sentAt: Date;
}
const sentHooks: ((m: SentMail) => Promise<void>)[] = [];
export function onCampaignMailSent(hook: (m: SentMail) => Promise<void>): void {
  sentHooks.push(hook);
}

async function emitAll(events: Emit[]): Promise<void> {
  for (const [event, data] of events) await emitMailcrmEvent(event, data);
}

async function onFailure(r: Ready, err: unknown): Promise<SendSlotResult> {
  const kind = isMailSendError(err) ? err.kind : 'transient';
  const message = (err as Error)?.message || 'Send failed';
  const base = { lead_id: r.lead.lead_id, lead_email: r.lead.email, campaign_id: r.campaign.id };

  if (kind === 'bounce' || kind === 'invalid_recipient') {
    failureRun.delete(r.mailbox.id);
    const prev = await transaction(async (db) => {
      await db.query('delete from mailcrm_email_log where id = $1', [r.logId]);
      const before = (
        await db.query<{ enrollment_status: string }>('select enrollment_status from mailcrm_campaign_lead where id = $1 for update', [r.lead.id])
      ).rows[0]?.enrollment_status;
      await db.query(`update mailcrm_campaign_lead set enrollment_status = 'bounced', updated_at = now() where id = $1`, [r.lead.id]);
      await db.query('delete from mailcrm_queue_slot where campaign_lead_id = $1', [r.lead.id]);
      return before ?? 'active';
    });
    await emitAll([
      ['email.bounced', { ...base, inbox_id: r.mailbox.id, error_type: kind, error_message: message }],
      ['lead.status_changed', { ...base, old_enrollment_status: prev, new_enrollment_status: 'bounced', reason: message }],
    ]);
    return 'bounced';
  }

  await exec('delete from mailcrm_email_log where id = $1', [r.logId]);
  if (kind === 'auth' || kind === 'permission') {
    // The password stopped working: stop this mailbox until someone fixes it and resumes it.
    await exec(`update mailcrm_mailbox set paused = true, ramp_up_paused_at = now(), updated_at = now() where id = $1 and not paused`, [r.mailbox.id]);
    logger.warn({ mailboxId: r.mailbox.id, kind }, 'MailCRM paused a mailbox after Zoho refused its login');
    await emitMailcrmEvent('token_expired', {
      inbox_id: r.mailbox.id,
      inbox_email: r.mailbox.email,
      provider: 'smtp',
      error_type: kind === 'auth' ? 'auth_failed' : 'permission_denied',
      error: message,
    });
    return 'auth_failed';
  }

  const run = (failureRun.get(r.mailbox.id) ?? 0) + 1;
  failureRun.set(r.mailbox.id, run);
  if (run >= SMTP_FAILURE_NOTIFY_THRESHOLD) {
    // Once per run of failures, as Quickly: the count starts again after the alert.
    failureRun.delete(r.mailbox.id);
    await emitMailcrmEvent('inbox.send_failing', {
      inbox_id: r.mailbox.id,
      inbox_email: r.mailbox.email,
      provider: 'smtp',
      consecutive_failures: run,
      last_send_error: message,
    });
  }
  logger.warn({ slotId: r.slot.id, mailboxId: r.mailbox.id, err: message }, 'MailCRM send failed for now; slot kept');
  return 'transient';
}

async function onSuccess(r: Ready, messageId: string, threadId: string | null, now: Date): Promise<SendSlotResult> {
  failureRun.delete(r.mailbox.id);
  const finalThread = threadId || r.prevThreadId;
  const events: Emit[] = [];
  await transaction(async (db) => {
    await db.query('update mailcrm_email_log set message_id = $2, thread_id = $3 where id = $1', [r.logId, messageId, finalThread]);
    await db.query('delete from mailcrm_queue_slot where id = $1', [r.slot.id]);
    const last = r.stepCount > 0 && r.step.position >= r.stepCount - 1;
    await db.query(
      `update mailcrm_campaign_lead
          set enrollment_status = case when $2 then 'completed' when enrollment_status = 'active' then 'contacted' else enrollment_status end,
              updated_at = now()
        where id = $1`,
      [r.lead.id, last],
    );
    events.push([
      'email.sent',
      {
        email_log_id: r.logId,
        lead_id: r.lead.lead_id,
        lead_email: r.lead.email,
        campaign_id: r.campaign.id,
        inbox_id: r.mailbox.id,
        inbox_email: r.mailbox.email,
        subject: r.subject,
        sequence_index: r.slot.step_position,
        message_id: messageId,
        thread_id: finalThread,
      },
    ]);
    if (r.simulate) events.push(...(await simulateEngagement(db, r, finalThread, now)));
  });
  await emitAll(events);
  for (const hook of sentHooks) {
    await hook({
      mailboxId: r.mailbox.id,
      leadId: r.lead.lead_id,
      leadEmail: r.lead.email,
      campaignId: r.campaign.id,
      subject: r.subject,
      body: r.body,
      isHtml: r.isHtml,
      messageId,
      threadId: finalThread,
      inReplyTo: r.inReplyTo,
      references: r.references,
      sentAt: now,
    }).catch((err) => logger.warn({ err }, 'MailCRM after-send hook failed'));
  }
  return r.simulate ? 'simulated' : 'sent';
}

/** Test mode: Quickly's simulated engagement — 40 % open, half of those click, 15 % reply. */
async function simulateEngagement(db: Db, r: Ready, threadId: string | null, at: Date): Promise<Emit[]> {
  const events: Emit[] = [];
  const ip = `10.0.${randomInt(256)}.${randomInt(1, 255)}`;
  if (Math.random() < 0.4) {
    await db.query('insert into mailcrm_email_open (email_log_id, ip_address, opened_at) values ($1, $2, $3)', [r.logId, ip, at]);
    await db.query('update mailcrm_email_log set opened = true where id = $1', [r.logId]);
    events.push(['email.opened', { email_log_id: r.logId, lead_id: r.lead.lead_id, campaign_id: r.campaign.id, ip_address: ip }]);
    if (Math.random() < 0.5) {
      const url = 'https://example.com/test-link';
      await db.query('insert into mailcrm_email_click (email_log_id, original_url, ip_address, clicked_at) values ($1, $2, $3, $4)', [r.logId, url, ip, at]);
      await db.query('update mailcrm_email_log set clicked = true where id = $1', [r.logId]);
      events.push(['email.clicked', { email_log_id: r.logId, lead_id: r.lead.lead_id, campaign_id: r.campaign.id, original_url: url, ip_address: ip }]);
    }
  }
  if (Math.random() < 0.15) {
    const { newReplyCampaignIds } = await recordLeadReply(db, { leadId: r.lead.lead_id, campaignIds: [r.campaign.id], threadId, at });
    if (newReplyCampaignIds.length) {
      events.push([
        'lead.replied',
        {
          lead_id: r.lead.lead_id,
          lead_email: r.lead.email,
          lead_name: r.lead.name,
          campaign_id: r.campaign.id,
          thread_id: threadId ?? 'fake-thread',
          inbox_id: r.mailbox.id,
          inbox_email: r.mailbox.email,
        },
      ]);
    }
  }
  return events;
}

let lastSentAt: Date | null = null;
let sentSinceStart = 0;

/** One slot, start to finish. Exported for the dev tools and tests; the scan is the normal caller. */
export async function sendSlot(slotId: string): Promise<SendSlotResult> {
  const now = await mailcrmNow();
  const testMode = (await getSetting<boolean>(SETTING.testMode, false)) === true;
  // Never asked in test mode (Quickly).
  const hookConfig = testMode ? null : await activeHook();
  let prepared = await transaction((db) => prepare(db, slotId, now, testMode, hookConfig ? { config: hookConfig } : null));
  if (prepared.kind === 'ask_hook' && hookConfig) {
    const asked = prepared;
    const answer = await askAndRecord(hookConfig, asked.lead, asked.campaign, now);
    prepared = await transaction((db) => prepare(db, slotId, now, testMode, { config: hookConfig, fresh: { leadId: asked.lead.id, decision: answer } }));
  }
  if (prepared.kind === 'ask_hook') return 'kept:hook_hold';
  if (prepared.kind === 'done') {
    await emitAll(prepared.events);
    return prepared.result;
  }
  const r = prepared.ready;
  // Quickly's order: the relay learns the links before the email exists anywhere it could be opened.
  // If it does not take them, the email is undone (its log row goes) and the slot waits for the next scan.
  if (r.beacon) {
    try {
      if (!r.beacon.creds) throw new Error('the Beacon address or setup token is missing: connect the Beacon again');
      await registerBeaconItems(r.beacon.creds, r.beacon.items);
    } catch (err) {
      await exec('delete from mailcrm_email_log where id = $1', [r.logId]).catch((e) =>
        logger.warn({ err: e, logId: r.logId }, 'MailCRM could not undo an email the Beacon refused'),
      );
      await reportSendRegistrationFailure(r.mailbox, err);
      return 'kept:beacon_failed';
    }
  }
  let messageId: string;
  let threadId: string | null;
  if (r.simulate) {
    messageId = newMessageId('simulated@test.local');
    threadId = r.prevThreadId ?? `test-thread-${r.logId}`;
  } else {
    try {
      const out = await sendFromMailbox(r.mailbox, {
        to: r.lead.email,
        subject: r.subject,
        fromName: r.fromName,
        ...(r.isHtml ? { html: r.body } : { text: r.body }),
        inReplyTo: r.inReplyTo,
        references: r.references,
        listUnsubscribeUrl: r.unsubscribeUrl,
        oneClickUnsubscribe: r.oneClick,
      });
      messageId = out.messageId;
      threadId = out.threadId;
    } catch (err) {
      return onFailure(r, err);
    }
  }
  const result = await onSuccess(r, messageId, threadId, now);
  lastSentAt = new Date();
  sentSinceStart++;
  return result;
}

// ---- The scan and the timers ----

const pending = new Set<string>();
const timers = new Set<NodeJS.Timeout>();
const running = new Set<Promise<unknown>>();
let overdueCursor: { at: Date; pos: number; id: string } | null = null;
let scanTimer: NodeJS.Timeout | null = null;
let scanning = false;
let stopping = false;
let lastScanAt: Date | null = null;

// At most MAX_CONCURRENT_SENDS sends at once; a freed place goes straight to the next in line.
let inFlight = 0;
const waiting: (() => void)[] = [];
async function acquire(): Promise<void> {
  if (inFlight < MAX_CONCURRENT_SENDS) {
    inFlight++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}
function release(): void {
  const next = waiting.shift();
  if (next) next();
  else inFlight--;
}

// One send at a time per mailbox in this process. Taken BEFORE a send place, so slots queued on one
// busy mailbox never hold places other mailboxes could use.
const mailboxChains = new Map<string, Promise<unknown>>();
function withMailbox<T>(mailboxId: string, fn: () => Promise<T>): Promise<T> {
  const prev = mailboxChains.get(mailboxId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  mailboxChains.set(mailboxId, tail);
  void tail.then(() => {
    if (mailboxChains.get(mailboxId) === tail) mailboxChains.delete(mailboxId);
  });
  return run;
}

function dispatch(slotId: string, mailboxId: string, delayMs: number): void {
  pending.add(slotId);
  const t = setTimeout(() => {
    timers.delete(t);
    if (stopping) {
      pending.delete(slotId);
      return;
    }
    const p = withMailbox(mailboxId, async () => {
      await acquire();
      try {
        return await sendSlot(slotId);
      } finally {
        release();
      }
    })
      .catch((err) => logger.error({ err, slotId }, 'MailCRM send failed unexpectedly; slot kept'))
      .finally(() => {
        pending.delete(slotId);
        running.delete(p);
      });
    running.add(p);
  }, Math.max(0, delayMs));
  timers.add(t);
}

interface ScanRow {
  id: string;
  scheduled_at: Date;
  position_in_day: number;
  mailbox_id: string;
}

async function due(now: Date, limit: number, opts: { upcoming?: boolean; overdue?: boolean; after?: typeof overdueCursor; exclude: string[] }): Promise<ScanRow[]> {
  const params: unknown[] = [new Date(now.getTime() + LOOKAHEAD_MS), opts.exclude, limit];
  const where: string[] = ['s.scheduled_at <= $1', 'not (s.id = any($2::uuid[]))', 'not c.paused', 'not m.paused', 'not m.detached'];
  if (opts.upcoming) where.push(`s.scheduled_at > $${params.push(now)}`);
  if (opts.overdue) where.push(`s.scheduled_at <= $${params.push(now)}`);
  if (opts.after) {
    const a = params.push(opts.after.at);
    params.push(opts.after.pos, opts.after.id);
    where.push(`(s.scheduled_at, s.position_in_day, s.id) > ($${a}, $${a + 1}, $${a + 2}::uuid)`);
  }
  return many<ScanRow>(
    `select s.id, s.scheduled_at, s.position_in_day, s.mailbox_id
       from mailcrm_queue_slot s
       join mailcrm_campaign c on c.id = s.campaign_id
       join mailcrm_mailbox m on m.id = s.mailbox_id
      where ${where.join(' and ')}
      order by s.scheduled_at, s.position_in_day, s.id
      limit $3`,
    params,
  );
}

/** Quickly's run_slot_scan_job: upcoming slots first, then overdue ones in turn, so a stuck head never starves the rest. */
export async function scanDueSlots(): Promise<number> {
  if (scanning || stopping) return 0;
  scanning = true;
  try {
    const now = await mailcrmNow();
    lastScanAt = new Date();
    const exclude = [...pending];
    const upcoming = await due(now, SCAN_BATCH, { upcoming: true, exclude });
    let overdue: ScanRow[] = [];
    const room = SCAN_BATCH - upcoming.length;
    if (room > 0) {
      const excluded = [...exclude, ...upcoming.map((r) => r.id)];
      overdue = await due(now, room, { overdue: true, after: overdueCursor, exclude: excluded });
      if (overdue.length < room && overdueCursor) {
        // Wrap around to the oldest overdue slots.
        overdue.push(...(await due(now, room - overdue.length, { overdue: true, exclude: [...excluded, ...overdue.map((r) => r.id)] })));
      }
    }
    const tail = overdue[overdue.length - 1];
    if (tail) overdueCursor = { at: tail.scheduled_at, pos: tail.position_in_day, id: tail.id };
    else if (!upcoming.length) overdueCursor = null;

    let dispatched = 0;
    for (const r of [...upcoming, ...overdue]) {
      if (pending.has(r.id)) continue;
      dispatch(r.id, r.mailbox_id, r.scheduled_at.getTime() - now.getTime());
      dispatched++;
    }
    if (dispatched) logger.info({ dispatched }, 'MailCRM scan dispatched sends');
    return dispatched;
  } finally {
    scanning = false;
  }
}

/**
 * A send interrupted by a restart left its log row without a Message-ID. Whether it reached the lead
 * is unknown, so it is never retried: its slot goes, and the enrollment moves on as if it was sent.
 */
async function settleInterruptedSends(): Promise<void> {
  const rows = await many<{ id: string }>(
    `with stale as (
       select id, campaign_id, lead_id, step_position from mailcrm_email_log
        where message_id = '' and sent_at < now() - make_interval(secs => $1)
     ), gone as (
       delete from mailcrm_queue_slot q using stale s, mailcrm_campaign_lead cl
        where cl.campaign_id = s.campaign_id and cl.lead_id = s.lead_id
          and q.campaign_lead_id = cl.id and q.step_position = s.step_position
     ), moved as (
       update mailcrm_campaign_lead cl set enrollment_status = 'contacted', updated_at = now()
         from stale s where cl.campaign_id = s.campaign_id and cl.lead_id = s.lead_id and cl.enrollment_status = 'active'
     )
     update mailcrm_email_log e set message_id = '<interrupted-' || e.id || '@mailcrm.local>'
       from stale s where e.id = s.id returning e.id`,
    [INTERRUPTED_AFTER_MS / 1000],
  );
  if (rows.length) logger.warn({ count: rows.length }, 'MailCRM settled sends interrupted by a restart');
}

export function senderStatus(): { running: boolean; lastScanAt: string | null; lastSentAt: string | null; sentSinceStart: number; pending: number } {
  return {
    running: scanTimer !== null,
    lastScanAt: lastScanAt?.toISOString() ?? null,
    lastSentAt: lastSentAt?.toISOString() ?? null,
    sentSinceStart,
    pending: pending.size,
  };
}

export function startSender(): void {
  if (scanTimer) return;
  stopping = false;
  void settleInterruptedSends()
    .catch((err) => logger.error({ err }, 'MailCRM could not settle interrupted sends'))
    .finally(() => void scanDueSlots().catch((err) => logger.error({ err }, 'MailCRM scan failed')));
  scanTimer = setInterval(() => void scanDueSlots().catch((err) => logger.error({ err }, 'MailCRM scan failed')), SCAN_EVERY_MS);
}

export async function stopSender(): Promise<void> {
  stopping = true;
  if (scanTimer) clearInterval(scanTimer);
  scanTimer = null;
  for (const t of timers) clearTimeout(t);
  timers.clear();
  pending.clear();
  // Sends already under way finish (their outcome must be written).
  await Promise.allSettled([...running]);
}

onMailcrmLifecycle({ start: startSender, stop: stopSender });
