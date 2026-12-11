import { exec, many, one, transaction } from '../../db/pool';
import { logger } from '../../config/logger';
import { Errors, AppError } from '../../domain/errors';
import { deriveHealth, type MailboxHealth } from '../../integrations/mail/smtp';
import { envMailboxFor, mailServers } from './config';
import { clearAuthCooldown } from './credentials';
import { effectiveDailyLimit, rampComplete, rampDay } from './ramp';
import { holdQueueLock } from './queue/lock';
import { requestGlobalRecalc } from './queue/requests';
import { mailcrmNow } from './time';
import { clearTrackingHostCache, domainProblem } from './tracking-domains';
import { disconnectBeacon } from './beacon';
import { env } from '../../config/env';

/**
 * Mailboxes (docs/mailcrm.md §Mailboxes): Quickly's /api/inboxes, with its rules —
 *  - warm-up: the clock restarts when warm-up is turned on or its start/step change while on; a
 *    pause freezes it and the resume moves it forward by the paused time; it turns itself off once
 *    the daily limit reaches the max;
 *  - pause `pause_leads` stops the mailbox's leads and clears their upcoming slots; `reassign` lets
 *    a rebuild hand them to the campaign's other mailboxes. Resume restarts only the leads THIS
 *    mailbox paused (Quickly resumed every paused lead of every campaign using it, manual pauses
 *    included);
 *  - delete keeps the send history (the log's mailbox becomes null).
 *
 * Every mailbox comes from MAILCRM_MAILBOXES (env-mailboxes.ts): the panel edits its name, limits,
 * warm-up and tracking, but can't add one, and deletes only a mailbox that has left env (`detached`)
 * — one still in env would come back on the next restart. Credentials stay in env.
 */

export interface MailboxRow {
  id: string;
  email: string;
  display_name: string;
  signature: string;
  detached: boolean;
  paused: boolean;
  max_per_day: number;
  wait_minutes: number;
  jitter_seconds: number;
  ramp_up_enabled: boolean;
  ramp_up_start: number;
  ramp_up_step: number;
  ramp_up_period_days: number;
  ramp_up_started_at: Date | null;
  ramp_up_paused_at: Date | null;
  tracking_domain: string | null;
  beacon_base_url: string | null;
  beacon_connected: boolean;
  created_at: Date;
  updated_at: Date;
}

interface ListRow extends MailboxRow {
  sent_today: string;
  pending_slots: string;
  last_test_ok: boolean | null;
  last_test_at: Date | null;
  last_test_error: string | null;
  last_send_error: string | null;
  last_send_at: Date | null;
}

export interface MailboxDto {
  id: string;
  email: string;
  displayName: string;
  signature: string;
  detached: boolean;
  paused: boolean;
  maxPerDay: number;
  waitMinutes: number;
  jitterSeconds: number;
  effectiveMaxPerDay: number;
  sentToday: number;
  pendingSlots: number;
  rampUpEnabled: boolean;
  rampUpStart: number;
  rampUpStep: number;
  rampUpPeriodDays: number;
  rampUpStartedAt: string | null;
  rampUpPausedAt: string | null;
  rampUpDay: number | null;
  trackingDomain: string | null;
  beaconConnected: boolean;
  beaconBaseUrl: string | null;
  health: MailboxHealth;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string;
  lastSendError: string;
  lastSendAt: string | null;
  /** In MAILCRM_MAILBOXES, so it has a password to send with. */
  connected: boolean;
  /** Replies can be read: connected, and MAILCRM_IMAP_HOST is set. */
  imapConfigured: boolean;
  createdAt: string;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

const SELECT = `
  select m.*,
         coalesce(st.n, 0) as sent_today,
         coalesce(ps.n, 0) as pending_slots,
         h.last_test_ok, h.last_test_at, h.last_test_error, h.last_send_error, h.last_send_at
    from mailcrm_mailbox m
    left join mailcrm_mailbox_health h on h.mailbox_id = m.id
    left join lateral (select count(*) as n from mailcrm_email_log l where l.mailbox_id = m.id and l.sent_at >= $1) st on true
    left join lateral (select count(*) as n from mailcrm_queue_slot q where q.mailbox_id = m.id and q.scheduled_at > $2) ps on true`;

function rampInput(r: MailboxRow) {
  return {
    maxPerDay: r.max_per_day,
    rampUpEnabled: r.ramp_up_enabled,
    rampUpStart: r.ramp_up_start,
    rampUpStep: r.ramp_up_step,
    rampUpStartedAt: r.ramp_up_started_at,
    rampUpPausedAt: r.ramp_up_paused_at,
    paused: r.paused,
    createdAt: r.created_at,
  };
}

function toDto(r: ListRow, now: Date): MailboxDto {
  const connected = !r.detached && !!envMailboxFor(r.email);
  return {
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    signature: r.signature,
    detached: r.detached,
    paused: r.paused,
    maxPerDay: r.max_per_day,
    waitMinutes: r.wait_minutes,
    jitterSeconds: r.jitter_seconds,
    effectiveMaxPerDay: effectiveDailyLimit(rampInput(r), now),
    sentToday: Number(r.sent_today),
    pendingSlots: Number(r.pending_slots),
    rampUpEnabled: r.ramp_up_enabled,
    rampUpStart: r.ramp_up_start,
    rampUpStep: r.ramp_up_step,
    rampUpPeriodDays: r.ramp_up_period_days,
    rampUpStartedAt: iso(r.ramp_up_started_at),
    rampUpPausedAt: iso(r.ramp_up_paused_at),
    rampUpDay: rampDay(rampInput(r), now),
    trackingDomain: r.tracking_domain,
    beaconConnected: r.beacon_connected,
    beaconBaseUrl: r.beacon_base_url,
    health: deriveHealth({ lastSendError: r.last_send_error, lastTestOk: r.last_test_ok, lastTestAt: r.last_test_at }),
    lastTestOk: r.last_test_ok,
    lastTestAt: iso(r.last_test_at),
    lastTestError: r.last_test_error ?? '',
    lastSendError: r.last_send_error ?? '',
    lastSendAt: iso(r.last_send_at),
    connected,
    imapConfigured: connected && !!mailServers().imapHost,
    createdAt: iso(r.created_at)!,
  };
}

function utcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Warm-up that reached the max turns itself off (Quickly's _maybe_complete_ramp_up). */
async function completeRamps(rows: MailboxRow[], now: Date): Promise<void> {
  const done = rows.filter((r) => rampComplete(rampInput(r), now)).map((r) => r.id);
  if (!done.length) return;
  await exec(`update mailcrm_mailbox set ramp_up_enabled = false, updated_at = now() where id = any($1::uuid[])`, [done]);
  for (const r of rows) if (done.includes(r.id)) r.ramp_up_enabled = false;
}

export async function listMailboxes(): Promise<MailboxDto[]> {
  const now = await mailcrmNow();
  const rows = await many<ListRow>(`${SELECT} order by m.created_at, m.email`, [utcMidnight(now).toISOString(), now.toISOString()]);
  await completeRamps(rows, now);
  return rows.map((r) => toDto(r, now));
}

export async function getMailbox(id: string): Promise<MailboxDto> {
  const now = await mailcrmNow();
  const row = await one<ListRow>(`${SELECT} where m.id = $3`, [utcMidnight(now).toISOString(), now.toISOString(), id]);
  if (!row) throw Errors.notFound('Mailbox not found');
  await completeRamps([row], now);
  return toDto(row, now);
}

export async function mailboxRow(id: string): Promise<MailboxRow> {
  const row = await one<MailboxRow>(`select * from mailcrm_mailbox where id = $1`, [id]);
  if (!row) throw Errors.notFound('Mailbox not found');
  return row;
}

/** What deleting or pausing would touch, for the confirm dialog. */
export async function mailboxUsage(id: string): Promise<{ campaigns: number; activeLeads: number; pendingSlots: number }> {
  await mailboxRow(id);
  const r = await one<{ campaigns: string; leads: string; slots: string }>(
    `select (select count(*) from mailcrm_campaign_mailbox where mailbox_id = $1) as campaigns,
            (select count(distinct q.campaign_lead_id) from mailcrm_queue_slot q where q.mailbox_id = $1) as leads,
            (select count(*) from mailcrm_queue_slot q where q.mailbox_id = $1) as slots`,
    [id],
  );
  return { campaigns: Number(r?.campaigns ?? 0), activeLeads: Number(r?.leads ?? 0), pendingSlots: Number(r?.slots ?? 0) };
}

/** Quickly's _normalise_tracking_domain: no scheme, no path, lower case (and no trailing dot). */
export function normaliseTrackingDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.trim().toLowerCase();
  for (const p of ['https://', 'http://']) if (d.startsWith(p)) d = d.slice(p.length);
  d = d.split('/')[0]!.split('?')[0]!.split('#')[0]!.replace(/\.+$/, '');
  return d || null;
}

export interface MailboxPatch {
  displayName?: string;
  signature?: string;
  maxPerDay?: number;
  waitMinutes?: number;
  jitterSeconds?: number;
  trackingDomain?: string | null;
  rampUpEnabled?: boolean;
  rampUpStart?: number;
  rampUpStep?: number;
  rampUpPeriodDays?: number;
  paused?: boolean;
}

export async function updateMailbox(id: string, patch: MailboxPatch): Promise<MailboxDto> {
  const m = await mailboxRow(id);
  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (col: string, value: unknown) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  let capacityChanged = false;
  if (patch.displayName !== undefined) set('display_name', patch.displayName);
  if (patch.signature !== undefined) set('signature', patch.signature);
  if (patch.maxPerDay !== undefined && patch.maxPerDay !== m.max_per_day) {
    set('max_per_day', patch.maxPerDay);
    capacityChanged = true;
  }
  if (patch.waitMinutes !== undefined && patch.waitMinutes !== m.wait_minutes) {
    set('wait_minutes', patch.waitMinutes);
    capacityChanged = true;
  }
  if (patch.jitterSeconds !== undefined && patch.jitterSeconds !== m.jitter_seconds) {
    set('jitter_seconds', patch.jitterSeconds);
    capacityChanged = true;
  }
  let domainChanged = false;
  if (patch.trackingDomain !== undefined) {
    const domain = normaliseTrackingDomain(patch.trackingDomain);
    if (domain !== (m.tracking_domain ?? null)) {
      if (domain) {
        // Links go through the Beacon while it is connected (trackingBaseFor), so a domain saved now would do nothing.
        if (m.beacon_connected) throw Errors.validation('Disconnect the Beacon before choosing another tracking option');
        if (!env.MAILCRM_TRACKING_CNAME_UI) throw Errors.validation('DNS setup is turned off on this server (MAILCRM_TRACKING_CNAME_UI)');
        const problem = domainProblem(domain);
        if (problem) throw Errors.validation(problem);
      }
      set('tracking_domain', domain);
      domainChanged = true;
    }
  }

  // Warm-up: restart the clock when it is switched on, or its curve changes while it is on.
  const enabling = patch.rampUpEnabled === true && !m.ramp_up_enabled;
  const nowOn = patch.rampUpEnabled ?? m.ramp_up_enabled;
  const curveChanged =
    (patch.rampUpStart !== undefined && patch.rampUpStart !== m.ramp_up_start) ||
    (patch.rampUpStep !== undefined && patch.rampUpStep !== m.ramp_up_step);
  if (patch.rampUpEnabled !== undefined && patch.rampUpEnabled !== m.ramp_up_enabled) {
    set('ramp_up_enabled', patch.rampUpEnabled);
    capacityChanged = true;
  }
  if (patch.rampUpStart !== undefined) set('ramp_up_start', patch.rampUpStart);
  if (patch.rampUpStep !== undefined) set('ramp_up_step', patch.rampUpStep);
  if (patch.rampUpPeriodDays !== undefined) set('ramp_up_period_days', patch.rampUpPeriodDays);
  if (enabling || (nowOn && curveChanged)) {
    sets.push('ramp_up_started_at = now()');
    capacityChanged = true;
  }

  if (patch.paused !== undefined && patch.paused !== m.paused) {
    set('paused', patch.paused);
    if (patch.paused) sets.push('ramp_up_paused_at = now()');
    else {
      sets.push(`ramp_up_started_at = case when ramp_up_started_at is not null and ramp_up_paused_at is not null
                   then ramp_up_started_at + (now() - ramp_up_paused_at) else ramp_up_started_at end`);
      sets.push('ramp_up_paused_at = null');
      clearAuthCooldown(id);
    }
    capacityChanged = true;
  }
  if (sets.length) {
    await exec(`update mailcrm_mailbox set ${sets.join(', ')}, updated_at = now() where id = $1`, params);
  }
  if (domainChanged) clearTrackingHostCache();
  if (capacityChanged) await requestGlobalRecalc('mailbox_updated');
  return getMailbox(id);
}

export type PauseAction = 'pause_leads' | 'reassign';

export async function pauseMailbox(id: string, action: PauseAction): Promise<MailboxDto> {
  const m = await mailboxRow(id);
  if (m.paused) throw Errors.validation('Mailbox is already paused');
  const now = await mailcrmNow();
  await transaction(async (client) => {
    await client.query(`update mailcrm_mailbox set paused = true, ramp_up_paused_at = now(), updated_at = now() where id = $1`, [id]);
    if (action === 'pause_leads') {
      // The leads waiting on this mailbox stop, and remember WHO stopped them for the resume.
      await client.query(
        `update mailcrm_campaign_lead cl
            set sending_paused = true, paused_by_mailbox_id = $1, updated_at = now()
          where cl.id in (select distinct q.campaign_lead_id from mailcrm_queue_slot q where q.mailbox_id = $1 and q.scheduled_at > $2)
            and not cl.sending_paused`,
        [id, now.toISOString()],
      );
      await client.query(`delete from mailcrm_queue_slot where mailbox_id = $1 and scheduled_at > $2`, [id, now.toISOString()]);
    }
  });
  // reassign: the rebuild skips the paused mailbox, so the other mailboxes take its leads.
  if (action === 'reassign') await requestGlobalRecalc('mailbox_paused_reassign');
  return getMailbox(id);
}

export async function unpauseMailbox(id: string): Promise<MailboxDto> {
  await mailboxRow(id);
  await transaction(async (client) => {
    await client.query(
      `update mailcrm_mailbox
          set paused = false,
              ramp_up_started_at = case when ramp_up_enabled and ramp_up_started_at is not null and ramp_up_paused_at is not null
                                        then ramp_up_started_at + (now() - ramp_up_paused_at) else ramp_up_started_at end,
              ramp_up_paused_at = null, updated_at = now()
        where id = $1`,
      [id],
    );
    await client.query(
      `update mailcrm_campaign_lead set sending_paused = false, paused_by_mailbox_id = null, updated_at = now() where paused_by_mailbox_id = $1`,
      [id],
    );
  });
  // A manual resume says the credentials are fixed: no 15-minute wait for the queued slots.
  clearAuthCooldown(id);
  await requestGlobalRecalc('mailbox_unpaused');
  return getMailbox(id);
}

export async function deleteMailbox(id: string, reassign: boolean): Promise<{ ok: true }> {
  const m = await mailboxRow(id);
  if (!m.detached) {
    throw new AppError(409, 'MAILBOX_IN_ENV', 'This mailbox is in MAILCRM_MAILBOXES. Remove it there and restart; it is then kept as detached and can be deleted.');
  }
  // A Beacon relay is asked to forget the mailbox first (Quickly left it serving the mailbox's links,
  // whose events then came back unsigned for). Best effort: the relay may be gone already.
  if (m.beacon_connected) {
    await disconnectBeacon(id).catch((err) => logger.warn({ err, mailboxId: id }, 'MailCRM could not disconnect the Beacon of a deleted mailbox'));
  }
  // Leads this mailbox paused are released first: once it is gone, `paused_by_mailbox_id` would be
  // nulled by the foreign key and they would look manually paused forever. Then campaign links,
  // slots and health go with the mailbox (cascades); the send log keeps its rows.
  const released = await transaction(async (client) => {
    await holdQueueLock(client); // the cascade reaches the slots a running rebuild is writing
    const r = await client.query(
      `update mailcrm_campaign_lead set sending_paused = false, paused_by_mailbox_id = null, updated_at = now()
        where paused_by_mailbox_id = $1`,
      [id],
    );
    await client.query(`delete from mailcrm_mailbox where id = $1`, [id]);
    return r.rowCount ?? 0;
  });
  if (reassign || released > 0) await requestGlobalRecalc('mailbox_deleted');
  if (m.tracking_domain) clearTrackingHostCache();
  return { ok: true };
}
