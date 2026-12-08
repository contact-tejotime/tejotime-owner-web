import { env, whatsappCountryCodes } from '../../config/env';
import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { phoneMatches, seal, sealPhone, unseal } from '../../domain/customer-data';
import { smsSender } from '../../integrations/sms';
import { whatsappSender } from '../../integrations/whatsapp';
import { isSmsCountryAllowed } from '../../lib/sms-country';
import { shouldDispatchSms } from '../../lib/sms-opt-in';
import {
  REMINDER_LEAD_MINUTES,
  SMS_TEMPLATES,
  isReminderDue,
  smsBodyBookingConfirmed,
  smsBodyReminder,
  smsBodyReview,
  smsDateTime,
} from '../../lib/sms-copy';
import { waParamsBookingConfirmed, waParamsReminder, waParamsReview } from '../../lib/whatsapp-copy';

/**
 * The three customer messages (docs/sms-opt-in-a2p.md): booking confirmation, 15-minute reminder,
 * post-visit review request. Every send goes through `recordSmsNotification`, which is the one
 * place that decides whether a provider is called at all — Twilio SMS, or WhatsApp for a number
 * in WHATSAPP_COUNTRY_CODES (docs/whatsapp-india.md).
 *
 * Names and numbers are encrypted in the database (docs/customer-data-encryption.md): each message
 * below decrypts the row it read, and `recordSmsNotification` encrypts what it stores.
 */

/** A row's customer, readable. */
function readable<T extends { customer_name: string; customer_phone: string | null }>(row: T): T;
function readable<T extends { customer_name: string; customer_phone: string | null }>(row: T | null): T | null;
function readable<T extends { customer_name: string; customer_phone: string | null }>(row: T | null): T | null {
  return row && { ...row, customer_name: unseal(row.customer_name), customer_phone: unseal(row.customer_phone) };
}

export interface SmsNotificationInput {
  businessId: string;
  phone: string | null | undefined;
  /** The visit-level consent flag for THIS kind of message (sms_opt_in or review_sms_opt_in). */
  optIn: boolean;
  queueEntryId?: string | null;
  appointmentId?: string | null;
  template: string;
  body: string;
  /** The same message as the approved WhatsApp template's {{1}}..{{n}} (lib/whatsapp-copy.ts). */
  waParams: string[];
}

/**
 * Which provider a customer's number gets. Read from the customer's own number, never
 * WHATSAPP_TEST_TO, and never from WHATSAPP_ENABLED: like SMS_ENABLED, that flag only decides
 * whether the sender calls out. So with it off an Indian number is recorded as a deferred WhatsApp
 * message rather than quietly falling back to a text Twilio would refuse anyway.
 */
export function messageChannelFor(phone: string): 'sms' | 'whatsapp' {
  return isSmsCountryAllowed(phone, whatsappCountryCodes) ? 'whatsapp' : 'sms';
}

/**
 * Persists an outbound message and dispatches via smsSender (Twilio when SMS_ENABLED) or
 * whatsappSender (Meta when WHATSAPP_ENABLED). A failed WhatsApp send is never retried as SMS: it
 * can still arrive (Meta reports some failures only later, on the webhook), and the customer would
 * get it twice. Never throws: notification bookkeeping must not break the mutation that triggered it.
 */
export async function recordSmsNotification(input: SmsNotificationInput): Promise<void> {
  const phone = input.phone || null;
  let optedOutAt: string | null = null;
  let optOutUnknown = false;
  if (phone) {
    try {
      const customer = await one<{ sms_opt_out_at: string | null }>(
        'select sms_opt_out_at from customer where business_id = $1 and phone = any($2::text[])',
        [input.businessId, phoneMatches(phone)],
      );
      optedOutAt = customer?.sms_opt_out_at ?? null;
    } catch {
      // Cannot prove they are still opted in — do not Twilio.
      optOutUnknown = true;
    }
  }
  // sms_opt_out_at is the customer's opt-out from these messages on any channel: a STOP on
  // WhatsApp sets it too (modules/webhooks/whatsapp.service.ts).
  const canSms =
    !optOutUnknown && shouldDispatchSms({ customerPhone: phone, smsOptIn: input.optIn, smsOptOutAt: optedOutAt });
  // No consent (the box unticked, or a STOP since) → no row at all. This used to record an 'in_app'
  // row, which only cluttered the owner's notification list with messages that were never sent.
  if (!canSms || !phone) return;
  const channel = messageChannelFor(phone);

  let row: { id: string } | null = null;
  try {
    row = await one<{ id: string }>(
      `insert into notification
         (business_id, queue_entry_id, appointment_id, channel, template, to_address, body, status, sent_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'queued', null)
       returning id`,
      [
        input.businessId,
        input.queueEntryId ?? null,
        input.appointmentId ?? null,
        channel,
        input.template,
        sealPhone(phone),
        seal(input.body),
      ],
    );
  } catch (err) {
    logger.warn({ err, template: input.template }, 'notification insert failed');
    return;
  }

  if (!row?.id) return;

  try {
    const result =
      channel === 'whatsapp'
        ? await whatsappSender.send(phone, input.template, input.waParams)
        : await smsSender.send(phone, input.body, input.template);
    await exec(
      `update notification
          set status = $1, provider_message_id = $2, sent_at = $3, error = $4
        where id = $5`,
      [
        result.id ? 'sent' : 'failed',
        result.id,
        result.id ? new Date().toISOString() : null,
        // A refusal of ours (e.g. 'country_not_allowed') is named so the row says why.
        result.id ? null : (result.error ?? (channel === 'whatsapp' ? 'WhatsApp send failed or deferred' : 'SMS send failed or deferred')),
        row.id,
      ],
    );
  } catch (err) {
    logger.warn({ err, template: input.template, channel }, 'message dispatch bookkeeping failed');
  }
}

/** The store's public booking page — the "Manage your booking" link. */
function storeUrl(phoneFull: string | null | undefined): string {
  const base = env.PUBLIC_WEB_URL.replace(/\/+$/, '');
  return phoneFull ? `${base}/${phoneFull}` : base;
}

/**
 * "Manage your booking" for a visit of a recurring series: the store page's manage view, with the
 * series' token after `#` so the browser never sends it to a server (or a log). A one-off booking
 * keeps the plain store link. Same domain either way — the registered sample's link is a value.
 */
export function manageUrl(phoneFull: string | null | undefined, seriesToken: string | null | undefined): string {
  if (!phoneFull || !seriesToken) return storeUrl(phoneFull);
  return `${storeUrl(phoneFull)}/v#${seriesToken}`;
}

/**
 * Message 1 — sent right after a website booking, only if the appointment-texts box was ticked.
 * Also sent for each visit the recurring-series job books (docs/recurring-appointments.md §4): it
 * is the regular's advance notice of their next date, which a 15-minute reminder cannot be.
 */
export async function sendBookingConfirmation(businessId: string, appointmentId: string): Promise<void> {
  const a = readable(await one<{
    customer_name: string;
    customer_phone: string | null;
    sms_opt_in: boolean;
    scheduled_start_at: string;
    name: string;
    timezone: string;
    phone_full: string | null;
    manage_token: string | null;
  }>(
    `select a.customer_name, a.customer_phone, a.sms_opt_in, a.scheduled_start_at,
            b.name, b.timezone, b.phone_full, s.manage_token
       from appointment a
       join business b on b.id = a.business_id
       left join appointment_series s on s.id = a.series_id
      where a.id = $1 and a.business_id = $2`,
    [appointmentId, businessId],
  ));
  if (!a || a.sms_opt_in !== true) return;
  const { date, time } = smsDateTime(a.scheduled_start_at, a.timezone);
  const link = manageUrl(a.phone_full, a.manage_token);
  await recordSmsNotification({
    businessId,
    phone: a.customer_phone,
    optIn: true,
    appointmentId,
    template: SMS_TEMPLATES.bookingConfirmed,
    body: smsBodyBookingConfirmed(a.customer_name, a.name, date, time, link),
    waParams: waParamsBookingConfirmed(a.customer_name, a.name, date, time, link),
  });
}

/**
 * Message 2 — the every-minute sweep. The SQL window is a coarse pre-filter (the partial index
 * from 0032 serves it); `isReminderDue` is the rule, and the conditional claim on
 * reminder_sent_at is what stops two overlapping sweeps from both texting.
 */
export async function appointmentReminderSweep(now = new Date()): Promise<number> {
  const horizon = new Date(now.getTime() + REMINDER_LEAD_MINUTES * 60_000).toISOString();
  const rows = await many<{
    id: string;
    business_id: string;
    customer_name: string;
    customer_phone: string | null;
    scheduled_start_at: string;
    created_at: string;
    name: string;
    address: string | null;
    phone_full: string | null;
  }>(
    `select a.id, a.business_id, a.customer_name, a.customer_phone, a.scheduled_start_at, a.created_at,
            b.name, b.address, b.phone_full
       from appointment a join business b on b.id = a.business_id
      where a.status = 'confirmed'
        and a.sms_opt_in
        and a.reminder_sent_at is null
        and a.customer_phone is not null
        and a.scheduled_start_at > $1
        and a.scheduled_start_at <= $2`,
    [now.toISOString(), horizon],
  );

  let sent = 0;
  for (const row of rows) {
    const a = readable(row);
    if (!isReminderDue({ startAt: a.scheduled_start_at, createdAt: a.created_at, now })) continue;
    const claimed = await exec(
      'update appointment set reminder_sent_at = now() where id = $1 and reminder_sent_at is null',
      [a.id],
    );
    if (!claimed) continue;
    await recordSmsNotification({
      businessId: a.business_id,
      phone: a.customer_phone,
      optIn: true,
      appointmentId: a.id,
      template: SMS_TEMPLATES.appointmentReminder,
      body: smsBodyReminder(a.customer_name, a.name, a.address),
      waParams: waParamsReminder(a.customer_name, a.name, a.address, storeUrl(a.phone_full)),
    });
    sent++;
  }
  return sent;
}

/** The queue entry + store fields both check-in texts need. */
async function loadCheckInEntry(businessId: string, entryId: string) {
  const entry = await one<{
    customer_name: string;
    customer_phone: string | null;
    sms_opt_in: boolean;
    name: string;
    timezone: string;
    phone_full: string | null;
    address: string | null;
  }>(
    `select q.customer_name, q.customer_phone, q.sms_opt_in,
            b.name, b.timezone, b.phone_full, b.address
       from queue_entry q join business b on b.id = q.business_id
      where q.id = $1 and q.business_id = $2`,
    [entryId, businessId],
  );
  return readable(entry);
}

/**
 * Message 1 for Check in — sent right after a website check-in, only if the box was ticked. A
 * walk-in has no booked time, so the approved wording carries the waitlist's estimate (now + the
 * estimated wait, on the store's clock); with no wait that is simply now. The link is the store
 * page, where Check Waitlist Status finds the place by phone.
 */
export async function sendCheckInConfirmation(businessId: string, entryId: string, waitMinutes: number): Promise<void> {
  const e = await loadCheckInEntry(businessId, entryId);
  if (!e || e.sms_opt_in !== true) return;
  const estimate = new Date(Date.now() + Math.max(0, waitMinutes) * 60_000);
  const { date, time } = smsDateTime(estimate, e.timezone);
  const link = storeUrl(e.phone_full);
  await recordSmsNotification({
    businessId,
    phone: e.customer_phone,
    optIn: true,
    queueEntryId: entryId,
    template: SMS_TEMPLATES.bookingConfirmed,
    body: smsBodyBookingConfirmed(e.customer_name, e.name, date, time, link),
    waParams: waParamsBookingConfirmed(e.customer_name, e.name, date, time, link),
  });
}

/**
 * Message 2 for Check in — called once, by the ticket broadcast in queue.service.ts, when the
 * one-shot `notified_eta_15_at` claim lands for a customer who joined with more than 15 minutes to
 * wait (isWaitlistReminderEligible). The claim is what makes it one-shot.
 */
export async function sendWaitlistReminder(businessId: string, entryId: string): Promise<void> {
  const e = await loadCheckInEntry(businessId, entryId);
  if (!e || e.sms_opt_in !== true) return;
  await recordSmsNotification({
    businessId,
    phone: e.customer_phone,
    optIn: true,
    queueEntryId: entryId,
    template: SMS_TEMPLATES.appointmentReminder,
    body: smsBodyReminder(e.customer_name, e.name, e.address),
    waParams: waParamsReminder(e.customer_name, e.name, e.address, storeUrl(e.phone_full)),
  });
}

/**
 * Message 3 — after checkout, only if the separate review box was ticked AND the store has set a
 * Google review link. One-shot via the thank_you_sent_at claim (0028).
 */
export async function sendReviewRequest(businessId: string, entryId: string): Promise<void> {
  const e = readable(await one<{
    customer_name: string;
    customer_phone: string | null;
    review_sms_opt_in: boolean;
    thank_you_sent_at: string | null;
    name: string;
    google_review_url: string | null;
    phone_full: string | null;
  }>(
    `select q.customer_name, q.customer_phone, q.review_sms_opt_in, q.thank_you_sent_at,
            b.name, b.google_review_url, b.phone_full
       from queue_entry q join business b on b.id = q.business_id
      where q.id = $1 and q.business_id = $2`,
    [entryId, businessId],
  ));
  const reviewUrl = e?.google_review_url?.trim();
  if (!e || e.review_sms_opt_in !== true || !e.customer_phone || !reviewUrl || e.thank_you_sent_at) return;
  const claimed = await exec(
    'update queue_entry set thank_you_sent_at = now() where id = $1 and thank_you_sent_at is null',
    [entryId],
  );
  if (!claimed) return;
  // Text our own short link (www.tejotime.com/<phone>/r → 302 to the Google form), not the raw
  // Google URL: carriers filter bit.ly-style shorteners, Google's write-review URLs are long, and
  // the redirect reads the link live so an owner's later edit still reaches texts already sent.
  // A store with no phone has no short link, so it falls back to the raw URL.
  const link = e.phone_full ? `${storeUrl(e.phone_full)}/r` : reviewUrl;
  await recordSmsNotification({
    businessId,
    phone: e.customer_phone,
    optIn: true,
    queueEntryId: entryId,
    template: SMS_TEMPLATES.reviewRequest,
    body: smsBodyReview(e.customer_name, e.name, link),
    waParams: waParamsReview(e.customer_name, e.name, link),
  });
}
