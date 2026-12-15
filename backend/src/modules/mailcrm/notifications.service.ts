import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { exec, many, one, transaction } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { smtpCredentials } from './credentials';
import { MAILCRM_EVENTS, onMailcrmEvent, type MailcrmEvent } from './events';
import { enqueueJob, registerJob } from './jobs';
import { likePattern } from './campaigns.service';
import { sendFromMailbox } from './transport';

/**
 * Notifications (docs/mailcrm.md §Notifications; Quickly's notifications.py and routers/notifications.py).
 *
 * Every MailCRM event except SILENT_EVENTS (`email.sent`) becomes a durable `notification_dispatch`
 * job, so the code that sends, tracks or syncs never waits for it and a restart doesn't lose it. The job writes one in-app notification per
 * owner (MailCRM is owner-only), and e-mails it to an owner who turned e-mail on and chose the event
 * (none chosen = all), at most N an hour (a send that fails doesn't use one of the N).
 *
 * The texts are Quickly's, with its slips fixed: `email.sent` named "a campaign" whenever the event
 * had no campaign id even when it had the name, a status change read keys no sender filled (it said
 * "from — to —"), `lead.verification_changed` read as an AI label, and opens and clicks named the
 * lead by its id. Quickly e-mailed from the owner's Google or Microsoft login; MailCRM has neither,
 * so it sends from a MailCRM mailbox the owner picks.
 */

// ---- Texts ----

export const NOTIFICATION_CATEGORIES = {
  email: ['email.sent', 'email.opened', 'email.clicked', 'email.bounced'],
  lead: [
    'lead.replied',
    'lead.unsubscribed',
    'lead.status_changed',
    'lead.interested',
    'lead.not_interested',
    'lead.out_of_office',
    'lead.wrong_person',
    'lead.auto_reply',
    'lead.verification_changed',
  ],
  system: ['daily_limit', 'rate_limit', 'token_expired', 'inbox.send_failing', 'feature.error'],
} as const satisfies Record<string, readonly MailcrmEvent[]>;
export type NotificationCategory = keyof typeof NOTIFICATION_CATEGORIES;

/**
 * Events that never become a notification, in the app or by e-mail (owner, 2026-12-11): a campaign
 * of 50 emails made 50 "Email sent" notifications, one after another, which buried the ones that
 * need a look. Schedule and the campaign's Analytics already list every send. Webhooks still get
 * these events. They stay in NOTIFICATION_CATEGORIES so notifications made before the change keep
 * their category.
 */
export const SILENT_EVENTS: readonly MailcrmEvent[] = ['email.sent'];
export const notifies = (event: string): boolean => !(SILENT_EVENTS as readonly string[]).includes(event);

type Data = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export interface BuiltNotification {
  title: string;
  /** Quickly's light markdown: **bold** and *italic*. */
  message: string;
  leadId: string | null;
  campaignId: string | null;
  mailboxId: string | null;
}

export function buildNotification(event: string, data: Data): BuiltNotification {
  const leadId = str(data.lead_id) || null;
  const campaignId = str(data.campaign_id) || null;
  const mailboxId = str(data.inbox_id) || null;
  const leadEmail = (fallback: string) => str(data.lead_email) || fallback;
  const inbox = str(data.inbox_email) || 'a mailbox';
  let title: string;
  let message: string;

  switch (event) {
    case 'email.sent': {
      const to = leadEmail('a lead');
      const campaign = str(data.campaign_name) || 'a campaign';
      title = `Email sent to ${to}`;
      message = `An email was successfully sent to **${to}** in **${campaign}**.`;
      break;
    }
    case 'email.opened':
      title = `Email opened by ${leadEmail('a lead')}`;
      message = 'A lead opened your email.';
      break;
    case 'email.clicked':
      title = `Link clicked by ${leadEmail('a lead')}`;
      message = `A lead clicked a link: ${str(data.original_url) || '—'}`;
      break;
    case 'email.bounced': {
      const to = leadEmail('unknown');
      title = `Email bounced — ${to}`;
      message = `An email to **${to}** bounced and could not be delivered.`;
      break;
    }
    case 'lead.replied': {
      const email = leadEmail('a lead');
      const name = str(data.lead_name);
      const who = name ? `${name} (${email})` : email;
      title = `Reply received from ${who}`;
      message = `**${who}** replied to your campaign email.`;
      break;
    }
    case 'lead.unsubscribed': {
      const email = leadEmail('unknown');
      title = `Lead unsubscribed — ${email}`;
      message = `**${email}** clicked the unsubscribe link.`;
      break;
    }
    case 'lead.status_changed': {
      const email = leadEmail('?');
      const from = str(data.old_status) || str(data.old_enrollment_status) || '—';
      const to = str(data.new_status) || str(data.new_enrollment_status) || '—';
      title = `Lead status changed — ${email}`;
      message = `**${email}** status changed from *${from}* to *${to}*.`;
      break;
    }
    case 'lead.verification_changed': {
      const email = leadEmail('?');
      // The verification run sends old_/new_verification_status (Quickly's keys).
      const from = str(data.old_verification_status) || str(data.old_status) || '—';
      const to = str(data.new_verification_status) || str(data.new_status) || '—';
      title = `Email check changed — ${email}`;
      message = `The address check for **${email}** changed from *${from}* to *${to}*.`;
      break;
    }
    case 'feature.error': {
      const label = str(data.label) || str(data.feature) || 'Unknown Feature';
      title = `Feature error — ${label}`;
      message = `A system feature encountered an error: ${str(data.error) || 'Unknown error'}`;
      break;
    }
    case 'daily_limit':
      title = `Daily limit hit — ${inbox}`;
      message = `**${inbox}** reached its daily sending limit.`;
      break;
    case 'rate_limit':
      title = `Rate limit triggered — ${inbox}`;
      message = `A rate limit was hit for **${inbox}**.`;
      break;
    case 'inbox.send_failing': {
      const streak = Number(data.consecutive_failures ?? 0) || 0;
      const error = str(data.error) || str(data.last_send_error) || 'unknown error';
      title = `Sending is failing — ${inbox}`;
      message =
        `**${inbox}** has failed to send ${streak} time(s) in a row and nothing is being delivered. ` +
        `Last error: *${error}*. Use Diagnose on the Mailboxes page for a staged report.`;
      break;
    }
    case 'token_expired': {
      const kind = str(data.error_type).toLowerCase();
      if (kind === 'imap_sync_failed') {
        // Sent only once nothing has synced for a while (unibox/sync.ts shouldNotifySyncFailure), or
        // when a mailbox has never synced: `down_minutes` is null then.
        const minutes = Number(data.down_minutes);
        const error = str(data.error);
        title = `Mailbox sync failed — ${inbox}`;
        message =
          (minutes > 0
            ? `**${inbox}** has not synced over IMAP for ${minutes} minutes, so new replies and bounces are not being read. `
            : `**${inbox}** could not be synced over IMAP. `) +
          (error ? `Last error: *${error}*. ` : '') +
          `Reply sync keeps retrying and catches up by itself once Zoho's IMAP server answers; if it never does, ` +
          `check MAILCRM_IMAP_HOST and MAILCRM_IMAP_PORT.`;
      } else if (kind.startsWith('imap')) {
        title = `IMAP authentication failed — ${inbox}`;
        message =
          `**${inbox}**'s IMAP login was rejected. Reply sync keeps retrying on its normal schedule and will ` +
          `recover once the mailbox credentials are fixed.`;
      } else {
        title = `SMTP authentication failed — ${inbox}`;
        message = `**${inbox}**'s SMTP relay rejected the login. Update its app password in MAILCRM_MAILBOXES, then resume it.`;
      }
      break;
    }
    default:
      if (event.startsWith('lead.')) {
        const label = titleCase(event.slice('lead.'.length));
        const email = leadEmail('?');
        title = `Lead classified as ${label} — ${email}`;
        message = `AI classified **${email}**'s reply as *${label}*.`;
      } else {
        title = `MailCRM notification — ${event}`;
        message = `Event: ${event} at ${str(data.timestamp)}`;
      }
  }
  return { title, message, leadId, campaignId, mailboxId };
}

/** The e-mail is plain text: Quickly's **bold** and *italic* marks come off. */
export function plainText(markdown: string): string {
  return markdown.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1');
}

/** The e-mail body: the message, then links into the panel when MAILCRM_PANEL_URL is set. */
export function emailBody(n: BuiltNotification, panelUrl: string | undefined = env.MAILCRM_PANEL_URL): string {
  let body = `${plainText(n.message)}\n\n—\n`;
  if (!panelUrl) return `${body}Open MailCRM → Notifications in the admin panel to see it.\n`;
  const base = panelUrl.replace(/\/+$/, '');
  body += `View in MailCRM: ${base}/mailcrm/notifications\n`;
  if (n.leadId) body += `View lead: ${base}/mailcrm/leads/${n.leadId}\n`;
  if (n.campaignId) body += `View campaign: ${base}/mailcrm/campaigns/${n.campaignId}\n`;
  return body;
}

// ---- Dispatch ----

/**
 * Fill in what a sender left out (Quickly looked up the mailbox address; names help too), so a text
 * says "support@…" rather than "a mailbox".
 */
async function enrich(data: Data): Promise<Data> {
  const out = { ...data };
  if (!str(out.inbox_email) && str(out.inbox_id)) {
    const m = await one<{ email: string }>('select email from mailcrm_mailbox where id = $1', [str(out.inbox_id)]).catch(() => null);
    if (m) out.inbox_email = m.email;
  }
  if (!str(out.campaign_name) && str(out.campaign_id)) {
    const c = await one<{ name: string }>('select name from mailcrm_campaign where id = $1', [str(out.campaign_id)]).catch(() => null);
    if (c) out.campaign_name = c.name;
  }
  if ((!str(out.lead_email) || out.lead_name === undefined) && str(out.lead_id)) {
    const l = await one<{ email: string; name: string | null }>('select email, name from mailcrm_lead where id = $1', [str(out.lead_id)]).catch(
      () => null,
    );
    if (l) {
      if (!str(out.lead_email)) out.lead_email = l.email;
      if (out.lead_name === undefined) out.lead_name = l.name ?? '';
    }
  }
  return out;
}

interface SenderMailbox {
  id: string;
  email: string;
  display_name: string;
}

/** The chosen mailbox when it can still send, else the first one that can. */
async function senderFor(chosenId: string | null): Promise<SenderMailbox | null> {
  const rows = await many<SenderMailbox>(
    `select id, email, display_name from mailcrm_mailbox where not detached order by (id = $1) desc, created_at, id`,
    [chosenId],
  );
  return rows.find((m) => smtpCredentials(m)) ?? null;
}

/** Take one of the hour's e-mails (a fresh hour starts the count again); false when they are used up. */
async function claimEmailSlot(adminId: string): Promise<boolean> {
  const row = await one(
    `update mailcrm_notification_config
        set rate_window_start = case when rate_window_start is null or rate_window_start <= now() - interval '1 hour'
                                     then now() else rate_window_start end,
            sent_this_hour = case when rate_window_start is null or rate_window_start <= now() - interval '1 hour'
                                  then 1 else sent_this_hour + 1 end
      where admin_id = $1
        and (rate_window_start is null or rate_window_start <= now() - interval '1 hour' or sent_this_hour < rate_limit_per_hour)
      returning admin_id`,
    [adminId],
  );
  return Boolean(row);
}

async function refundEmailSlot(adminId: string): Promise<void> {
  await exec('update mailcrm_notification_config set sent_this_hour = greatest(sent_this_hour - 1, 0) where admin_id = $1', [adminId]);
}

/**
 * One event: an in-app notification for every owner, then the e-mails. The in-app rows go in one
 * transaction (a failure there retries the job with nothing written); an e-mail that fails is logged
 * and not retried, so a retry can never write the in-app rows twice.
 */
export async function dispatchNotification(event: string, rawData: Data): Promise<{ inApp: number; emailed: number }> {
  // Also here, not only where jobs are queued: a job queued before the deploy still runs after it.
  if (!notifies(event)) return { inApp: 0, emailed: 0 };
  const owners = await many<{ id: string }>(`select id from admins where role = 'owner' and is_active order by created_at, id`);
  if (!owners.length) return { inApp: 0, emailed: 0 };
  const data = await enrich(rawData);
  const n = buildNotification(event, data);

  await transaction(async (db) => {
    for (const o of owners) {
      // A lead, campaign or mailbox deleted since the event is simply not linked.
      await db.query(
        `insert into mailcrm_notification (admin_id, event, title, message, lead_id, campaign_id, mailbox_id, data)
         values ($1, $2, $3, $4,
                 (select id from mailcrm_lead where id = $5::uuid),
                 (select id from mailcrm_campaign where id = $6::uuid),
                 (select id from mailcrm_mailbox where id = $7::uuid),
                 $8::jsonb)`,
        [o.id, event, n.title, n.message, uuidOrNull(n.leadId), uuidOrNull(n.campaignId), uuidOrNull(n.mailboxId), JSON.stringify(data)],
      );
    }
  });

  let emailed = 0;
  const configs = await many<{ admin_id: string; notification_email: string; events: string[]; sender_mailbox_id: string | null }>(
    `select admin_id, notification_email, events, sender_mailbox_id from mailcrm_notification_config
      where enabled and admin_id = any($1::uuid[])`,
    [owners.map((o) => o.id)],
  );
  for (const c of configs) {
    if (c.events.length && !c.events.includes(event)) continue;
    const to = c.notification_email.trim();
    if (!to) continue;
    if (!(await claimEmailSlot(c.admin_id))) {
      logger.debug({ adminId: c.admin_id, event }, 'MailCRM notification e-mail skipped: hourly limit reached');
      continue;
    }
    try {
      const sender = await senderFor(c.sender_mailbox_id);
      if (!sender) throw new Error('no mailbox can send (none left in MAILCRM_MAILBOXES)');
      await sendFromMailbox(sender, { to, subject: n.title, text: emailBody(n), fromName: 'MailCRM' }, { recordHealth: false });
      emailed++;
    } catch (err) {
      await refundEmailSlot(c.admin_id);
      logger.warn({ err, adminId: c.admin_id, event }, 'MailCRM notification e-mail failed');
    }
  }
  return { inApp: owners.length, emailed };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v: string | null) => (v && UUID.test(v) ? v : null);

registerJob('notification_dispatch', async (payload: { event: string; data: Data }) => {
  await dispatchNotification(payload.event, payload.data ?? {});
});

onMailcrmEvent(async (event, data) => {
  if (!notifies(event)) return;
  await enqueueJob('notification_dispatch', { event, data });
});

// ---- The notification centre ----

export interface NotificationDto {
  id: string;
  event: string;
  category: NotificationCategory | null;
  title: string;
  message: string;
  leadId: string | null;
  campaignId: string | null;
  mailboxId: string | null;
  readAt: string | null;
  createdAt: string;
}

interface NotificationRow {
  id: string;
  event: string;
  title: string;
  message: string;
  lead_id: string | null;
  campaign_id: string | null;
  mailbox_id: string | null;
  read_at: Date | null;
  created_at: Date;
}

export function categoryOf(event: string): NotificationCategory | null {
  for (const [cat, events] of Object.entries(NOTIFICATION_CATEGORIES)) {
    if ((events as readonly string[]).includes(event)) return cat as NotificationCategory;
  }
  return event.startsWith('lead.') ? 'lead' : null;
}

const toDto = (r: NotificationRow): NotificationDto => ({
  id: r.id,
  event: r.event,
  category: categoryOf(r.event),
  title: r.title,
  message: r.message,
  leadId: r.lead_id,
  campaignId: r.campaign_id,
  mailboxId: r.mailbox_id,
  readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

export async function unreadCount(adminId: string): Promise<number> {
  return (await one<{ n: number }>('select count(*)::int as n from mailcrm_notification where admin_id = $1 and read_at is null', [adminId]))?.n ?? 0;
}

/** What the list, the per-type counts and the bulk actions narrow the owner's notifications to. */
export interface NotificationFilters {
  unreadOnly?: boolean;
  /** Search in the title and message. */
  q?: string;
  category?: NotificationCategory;
  /** One event, e.g. `email.opened`: the page's type pills (owner, 2026-12-15). */
  event?: MailcrmEvent;
}

/**
 * The WHERE clause for one owner's notifications under `f`, with its parameters ($1 is the owner).
 * The list, mark-read and bulk delete all build it here, so a bulk action on "these" touches exactly
 * the rows the list shows.
 */
function matchSql(adminId: string, f: NotificationFilters): { where: string; params: unknown[] } {
  const conds = ['admin_id = $1'];
  const params: unknown[] = [adminId];
  if (f.unreadOnly) conds.push('read_at is null');
  if (f.q?.trim()) {
    params.push(likePattern(f.q.trim()));
    conds.push(`(title ilike $${params.length} escape '\\' or message ilike $${params.length} escape '\\')`);
  }
  if (f.category) {
    params.push([...NOTIFICATION_CATEGORIES[f.category]]);
    conds.push(`event = any($${params.length}::text[])`);
  }
  if (f.event) {
    params.push(f.event);
    conds.push(`event = $${params.length}`);
  }
  return { where: conds.join(' and '), params };
}

/** One type's figures for the page's type pills: `count` under the tab and search, `unread` of those. */
export interface NotificationEventCount {
  event: string;
  count: number;
  unread: number;
}

/**
 * One page of the owner's notifications, newest first. Search, category and type run on the server
 * (fix: Quickly filtered only the rows already loaded). `total` and `unread` are the owner's whole
 * counts, for the tab labels; `matching` counts what the filters let through, for paging.
 *
 * `byEvent` is each type's count for the type pills (owner, 2026-12-15: a campaign of 1,000 emails
 * buried the replies under the opens). It applies the tab and the search but NOT the type or category
 * filter, or picking one type would zero every other pill and the owner could not switch to it.
 */
export async function listNotifications(
  adminId: string,
  q: NotificationFilters & { limit: number; offset: number },
): Promise<{ items: NotificationDto[]; total: number; unread: number; matching: number; byEvent: NotificationEventCount[] }> {
  const { where, params } = matchSql(adminId, q);
  const facet = matchSql(adminId, { unreadOnly: q.unreadOnly, q: q.q });
  const [rows, counts, matching, byEvent] = await Promise.all([
    many<NotificationRow>(
      `select id, event, title, message, lead_id, campaign_id, mailbox_id, read_at, created_at
         from mailcrm_notification where ${where}
        order by created_at desc, id desc limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, q.limit, q.offset],
    ),
    one<{ total: number; unread: number }>(
      `select count(*)::int as total, count(*) filter (where read_at is null)::int as unread from mailcrm_notification where admin_id = $1`,
      [adminId],
    ),
    one<{ n: number }>(`select count(*)::int as n from mailcrm_notification where ${where}`, params),
    many<NotificationEventCount>(
      `select event, count(*)::int as count, count(*) filter (where read_at is null)::int as unread
         from mailcrm_notification where ${facet.where}
        group by event order by event`,
      facet.params,
    ),
  ]);
  return { items: rows.map(toDto), total: counts?.total ?? 0, unread: counts?.unread ?? 0, matching: matching?.n ?? 0, byEvent };
}

export async function markRead(adminId: string, id: string): Promise<{ ok: true }> {
  const row = await one(
    'update mailcrm_notification set read_at = coalesce(read_at, now()) where id = $1 and admin_id = $2 returning id',
    [id, adminId],
  );
  if (!row) throw Errors.notFound('Notification not found');
  return { ok: true };
}

/** Marks read every unread notification the filters match; no filters = all of them, as before. */
export async function markAllRead(adminId: string, f: Omit<NotificationFilters, 'unreadOnly'> = {}): Promise<{ ok: true; updated: number }> {
  const { where, params } = matchSql(adminId, { ...f, unreadOnly: true });
  const updated = await exec(`update mailcrm_notification set read_at = now() where ${where}`, params);
  return { ok: true, updated };
}

export async function deleteNotification(adminId: string, id: string): Promise<{ ok: true }> {
  const n = await exec('delete from mailcrm_notification where id = $1 and admin_id = $2', [id, adminId]);
  if (!n) throw Errors.notFound('Notification not found');
  return { ok: true };
}

/**
 * Deletes every notification of one type the filters match: the page's "Delete these" (owner,
 * 2026-12-15). The type is required here and in the route, so no request can wipe the whole list.
 */
export async function deleteNotifications(
  adminId: string,
  f: Omit<NotificationFilters, 'category'> & { event: MailcrmEvent },
): Promise<{ ok: true; deleted: number }> {
  if (!f.event) throw Errors.validation('Choose the type of notifications to delete');
  const { where, params } = matchSql(adminId, f);
  const deleted = await exec(`delete from mailcrm_notification where ${where}`, params);
  return { ok: true, deleted };
}

// ---- Preferences (the e-mail channel) ----

export interface NotificationConfigDto {
  enabled: boolean;
  notificationEmail: string;
  events: string[];
  rateLimitPerHour: number;
  senderMailboxId: string | null;
}

export async function getNotificationConfig(adminId: string): Promise<NotificationConfigDto> {
  const row = await one<{ enabled: boolean; notification_email: string; events: string[]; rate_limit_per_hour: number; sender_mailbox_id: string | null }>(
    'select enabled, notification_email, events, rate_limit_per_hour, sender_mailbox_id from mailcrm_notification_config where admin_id = $1',
    [adminId],
  );
  if (!row) return { enabled: false, notificationEmail: '', events: [], rateLimitPerHour: 10, senderMailboxId: null };
  return {
    enabled: row.enabled,
    notificationEmail: row.notification_email,
    events: row.events,
    rateLimitPerHour: row.rate_limit_per_hour,
    senderMailboxId: row.sender_mailbox_id,
  };
}

export async function saveNotificationConfig(adminId: string, input: NotificationConfigDto): Promise<NotificationConfigDto> {
  const invalid = input.events.filter((e) => !(MAILCRM_EVENTS as readonly string[]).includes(e));
  if (invalid.length) throw Errors.validation(`Invalid event types: ${invalid.join(', ')}`);
  const email = input.notificationEmail.trim();
  // Quickly fell back to the login's address; an admin here has only a mobile number.
  if (input.enabled && !email) throw Errors.validation('Enter the address to send notification e-mails to');
  if (input.senderMailboxId && !(await one('select 1 from mailcrm_mailbox where id = $1 and not detached', [input.senderMailboxId]))) {
    throw Errors.validation('Choose a mailbox that is still in MAILCRM_MAILBOXES');
  }
  await exec(
    `insert into mailcrm_notification_config (admin_id, enabled, notification_email, events, rate_limit_per_hour, sender_mailbox_id, updated_at)
     values ($1, $2, $3, $4, $5, $6, now())
     on conflict (admin_id) do update
       set enabled = excluded.enabled, notification_email = excluded.notification_email, events = excluded.events,
           rate_limit_per_hour = excluded.rate_limit_per_hour, sender_mailbox_id = excluded.sender_mailbox_id, updated_at = now()`,
    [adminId, input.enabled, email, [...new Set(input.events)], input.rateLimitPerHour, input.senderMailboxId],
  );
  return getNotificationConfig(adminId);
}
