'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Ban,
  CalendarClock,
  CheckCheck,
  Clock,
  Copy,
  Download,
  Eye,
  Hourglass,
  Loader2,
  MessageCircle,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Send,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  CampaignBatch,
  CampaignDetail,
  CampaignRecipient,
  CampaignRecipientStatus,
  CampaignSendResult,
} from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wacrm/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@wacrm/components/ui/dialog';
import { useCan } from '@wacrm/hooks/use-can';
import { CostBreakdown } from '@wacrm/components/broadcasts/cost-breakdown';
import { StatusBadge } from '@wacrm/components/campaigns/status-badge';
import { BatchTable, batchGone } from '@wacrm/components/campaigns/batch-table';
import { TimeZoneSelect, dateLabel } from '@wacrm/components/campaigns/batch-schedule';
import { RecipientsTable, isRetryable } from '@wacrm/components/campaigns/recipients-table';
import { EditNumberDialog, EditTimeDialog, QuotaDialog, RenameDialog, RetryDialog } from '@wacrm/components/campaigns/campaign-dialogs';
import {
  DEFAULT_BATCH_TIME,
  addDays,
  firstBatchDate,
  localNow,
  rescheduleFrom,
  scheduleNotes,
  type BatchSlot,
  type ScheduleEntry,
} from '@wacrm/lib/campaign-schedule';
import { CAMPAIGN_RECIPIENT_STATUSES, getCampaignStatus } from '@wacrm/lib/campaign-status';
import {
  batchQuota,
  campaignAction,
  dailyLimitOf,
  editRecipientNumber,
  getCampaign,
  listRecipients,
  markRecipientInvalid,
  retryRecipients,
  sendBatch,
  updateCampaign,
  updateSchedule,
  type RetryMode,
} from '@wacrm/lib/campaigns';

/** Refresh while messages are on their way; slower otherwise, for the webhook's statuses and replies. */
const POLL_SENDING_MS = 5_000;
const POLL_IDLE_MS = 30_000;

type StatusFilter = CampaignRecipientStatus | 'interested' | 'all';

/** A batch's time as the schedule rules read it; null = by hand. */
function slotOf(b: CampaignBatch): ScheduleEntry {
  return b.scheduled_date && b.scheduled_time ? { date: b.scheduled_date, time: b.scheduled_time } : null;
}

/**
 * The batch that goes next by itself: the earliest time among batches with stores left (one may have
 * started and be topping up). Batches don't wait for each other (2026-12-14), so a by-hand batch is
 * "next" only when no batch with stores left has a time.
 */
function upcomingBatch(batches: CampaignBatch[]): CampaignBatch | null {
  const left = batches.filter((b) => b.counts.remaining > 0 && b.status !== 'cancelled');
  const timed = left.filter((b) => b.scheduled_at !== null);
  if (timed.length === 0) return left[0] ?? null;
  return timed.reduce((a, b) => (new Date(b.scheduled_at!).getTime() < new Date(a.scheduled_at!).getTime() ? b : a));
}

function StatCard({ label, value, icon, color }: { label: string; value: number; icon: React.ReactNode; color: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-3">
      <div className={`flex h-7 w-7 items-center justify-center rounded-lg ${color}`}>{icon}</div>
      <p className="mt-2 text-xl font-bold tabular-nums text-foreground">{value.toLocaleString()}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

/** RFC 4180: every field quoted, so commas, quotes and new lines round-trip. */
function toCsv(rows: string[][]): string {
  const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(escape).join(',')).join('\n');
}

function downloadCsv(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8;' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * A campaign (docs/wacrm.md "Campaigns"): the header numbers and progress, the batches ("Send now"
 * on the next one only), and every store with its status, error and reply, with retries by the
 * rules on Meta's error codes. The sending itself is the server's background sender: this page can
 * be closed at any time, and it polls for what has changed.
 */
export default function CampaignDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const t = useTranslations('Campaigns.detail');
  const tCampaigns = useTranslations('Campaigns');
  const tStatus = useTranslations('Campaigns.status');
  const tBatch = useTranslations('Campaigns.batchTable');
  const tRec = useTranslations('Campaigns.recipients');
  const tRetry = useTranslations('Campaigns.retry');
  const tCsv = useTranslations('Campaigns.csv');
  const tEdit = useTranslations('Campaigns.editNumber');
  const canAct = useCan('send-messages');

  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [recipients, setRecipients] = useState<CampaignRecipient[]>([]);
  const [batchFilter, setBatchFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [ticked, setSelected] = useState<Set<string>>(new Set());

  const [busy, setBusy] = useState(false);
  const [sendingBatchId, setSendingBatchId] = useState<string | null>(null);
  const [confirmSend, setConfirmSend] = useState<{ batch: CampaignBatch; ready: number } | null>(null);
  const [quota, setQuota] = useState<{ remaining: number; needed: number; cap: number } | null>(null);
  /** What "Send only N now" re-sends: a batch, or a retry. */
  const [quotaRetry, setQuotaRetry] = useState<((limit: number) => void) | null>(null);
  const [retryTarget, setRetryTarget] = useState<{ all: boolean; count: number } | null>(null);
  const [editing, setEditing] = useState<CampaignRecipient | null>(null);
  const [confirmAction, setConfirmAction] = useState<'pause' | 'resume' | 'cancel' | null>(null);
  const [editTime, setEditTime] = useState<CampaignBatch | null>(null);
  /** The name as it was when Rename opened: a poll while the dialog is open can't reset what is typed. */
  const [renaming, setRenaming] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [c, r] = await Promise.all([
      getCampaign(id),
      listRecipients(id, {
        batchId: batchFilter === 'all' ? undefined : batchFilter,
        status: statusFilter === 'all' ? undefined : statusFilter,
      }),
    ]);
    if (c.error?.status === 404) setNotFound(true);
    if (c.data) setDetail(c.data);
    if (r.data) setRecipients(r.data.recipients);
  }, [id, batchFilter, statusFilter]);

  useEffect(() => {
    load();
  }, [load]);

  // Ticks only count for rows still shown and still retryable (a poll may have changed them).
  const selected = useMemo(() => {
    const ok = new Set(recipients.filter(isRetryable).map((r) => r.id));
    return new Set([...ticked].filter((x) => ok.has(x)));
  }, [ticked, recipients]);

  const campaign = detail?.campaign;
  const sending = (campaign?.counts.in_flight ?? 0) > 0;
  const live = campaign ? campaign.status !== 'cancelled' : false;

  useEffect(() => {
    if (!live && !sending) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (!timer) timer = setInterval(load, sending ? POLL_SENDING_MS : POLL_IDLE_MS);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else {
        load();
        start();
      }
    };
    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [live, sending, load]);

  // ---- Sending a batch ----------------------------------------------------------------------------

  function reportSend(result: CampaignSendResult) {
    if (result.sent) toast.success(tBatch('toastSent', { count: result.sent }));
    if (result.held) toast.info(tBatch('toastHeld', { count: result.held }));
    if (result.skipped) toast.info(tBatch('toastSkipped', { count: result.skipped }));
  }

  async function doSend(batch: CampaignBatch, limit?: number) {
    setSendingBatchId(batch.id);
    const { data, error } = await sendBatch(id, batch.id, limit);
    setSendingBatchId(null);
    const over = dailyLimitOf(error);
    if (over) {
      setQuotaRetry(() => (n: number) => doSend(batch, n));
      setQuota(over);
      return;
    }
    if (error || !data) {
      toast.error(tBatch('toastSendFailed', { error: error?.message ?? '' }));
      return;
    }
    setQuota(null);
    setDetail(data);
    reportSend(data.result);
    load();
  }

  /** Send now: first how it sits with the daily limit, then a confirmation or "Send only N now". */
  async function handleSendNow(batch: CampaignBatch) {
    setSendingBatchId(batch.id);
    const { data, error } = await batchQuota(id, batch.id);
    setSendingBatchId(null);
    if (error || !data) {
      toast.error(tBatch('toastSendFailed', { error: error?.message ?? '' }));
      return;
    }
    if (!data.fits) {
      setQuotaRetry(() => (n: number) => doSend(batch, n));
      setQuota({ remaining: data.remaining, needed: data.needed, cap: data.cap });
      return;
    }
    setConfirmSend({ batch, ready: data.ready });
  }

  // ---- Retrying -----------------------------------------------------------------------------------

  async function doRetry(mode: RetryMode, target: { all: boolean; ids: string[] }, limit?: number) {
    setBusy(true);
    const { data, error } = await retryRecipients(id, {
      ...(target.all ? { all: true } : { recipientIds: target.ids }),
      mode,
      ...(limit !== undefined ? { limit } : {}),
    });
    setBusy(false);
    const over = dailyLimitOf(error);
    if (over) {
      setRetryTarget(null);
      setQuotaRetry(() => (n: number) => doRetry(mode, target, n));
      setQuota(over);
      return;
    }
    if (error || !data) {
      toast.error(tRetry('toastFailed', { error: error?.message ?? '' }));
      return;
    }
    setRetryTarget(null);
    setQuota(null);
    setSelected(new Set());
    setDetail(data);
    const r = data.result;
    if (r.moved) toast.success(tRetry('toastMoved', { count: r.moved }));
    else if (r.sent) toast.success(tRetry('toastSent', { count: r.sent }));
    if (r.held) toast.info(tBatch('toastHeld', { count: r.held }));
    if (r.refused) toast.info(tRetry('toastRefused', { count: r.refused }));
    load();
  }

  // ---- Campaign actions -----------------------------------------------------------------------------

  async function runAction(action: 'pause' | 'resume' | 'cancel') {
    setBusy(true);
    const { data, error } = await campaignAction(id, action);
    setBusy(false);
    setConfirmAction(null);
    if (error || !data) {
      toast.error(t('toastActionFailed', { error: error?.message ?? '' }));
      return;
    }
    setDetail(data);
    toast.success(t(action === 'pause' ? 'toastPaused' : action === 'resume' ? 'toastResumed' : 'toastCancelled'));
    load();
  }

  /** The name is the panel's own label: renaming touches no batch, time or store, so any status may. */
  async function handleRename(name: string) {
    setBusy(true);
    const { data, error } = await updateCampaign(id, { name });
    setBusy(false);
    if (error || !data) {
      toast.error(t('toastActionFailed', { error: error?.message ?? '' }));
      return;
    }
    setRenaming(null);
    setDetail(data);
    toast.success(t('toastRenamed'));
  }

  /** Resume asks first when the next batch's time passed while paused: it would go within a minute. */
  function handleResume() {
    const next = detail ? upcomingBatch(detail.batches) : null;
    if (next?.scheduled_at && new Date(next.scheduled_at) <= new Date()) setConfirmAction('resume');
    else runAction('resume');
  }

  // ---- Batch times --------------------------------------------------------------------------------

  /** "Change time": this batch only, or with "and the rest", every later unsent batch a day apart. */
  async function saveTime(entry: ScheduleEntry, rest: boolean) {
    if (!editTime || !detail) return;
    const list = detail.batches.map(slotOf);
    const at = detail.batches.findIndex((b) => b.id === editTime.id);
    list[at] = entry;
    const changes = [{ id: editTime.id, date: entry?.date ?? null, time: entry?.time ?? null }];
    if (rest && entry) {
      const moved = rescheduleFrom(list, at);
      detail.batches.forEach((b, k) => {
        const slot = moved[k];
        if (k > at && slot && !batchGone(b)) changes.push({ id: b.id, date: slot.date, time: slot.time });
      });
    }
    setBusy(true);
    const { data, error } = await updateSchedule(id, { batches: changes });
    setBusy(false);
    if (error || !data) {
      toast.error(t('scheduleCard.failed', { error: error?.message ?? '' }));
      return;
    }
    setEditTime(null);
    setDetail(data);
    toast.success(t('scheduleCard.saved'));
  }

  /** The dialog's start for a by-hand batch: the day after the nearest earlier timed batch, or Batch 1's default. */
  function fallbackSlot(batch: CampaignBatch): BatchSlot {
    const batches = detail?.batches ?? [];
    const at = batches.findIndex((b) => b.id === batch.id);
    for (let k = at - 1; k >= 0; k--) {
      const s = slotOf(batches[k]);
      if (s) return { date: addDays(s.date, at - k), time: s.time };
    }
    const tz = detail?.campaign.timezone ?? 'Asia/Kolkata';
    return { date: firstBatchDate(tz, new Date()), time: DEFAULT_BATCH_TIME };
  }

  async function handleMarkInvalid(r: CampaignRecipient) {
    const { error } = await markRecipientInvalid(id, r.id);
    if (error) toast.error(tRec('toastFailed', { error: error.message }));
    else {
      toast.success(tRec('toastMarkedInvalid'));
      load();
    }
  }

  async function handleEditNumber(phone: string) {
    if (!editing) return;
    setBusy(true);
    const { error } = await editRecipientNumber(id, editing.id, phone.trim() || null);
    setBusy(false);
    if (error) {
      toast.error(tRec('toastFailed', { error: error.message }));
      return;
    }
    setEditing(null);
    toast.success(tEdit('toastSaved'));
    load();
  }

  function handleExport() {
    const yesNo = (b: boolean) => (b ? tCsv('yes') : tCsv('no'));
    const at = (v: string | null) => (v ? new Date(v).toISOString() : '');
    const rows = [
      ['name', 'phone', 'batch', 'status', 'attempts', 'sentAt', 'deliveredAt', 'readAt', 'repliedAt', 'failedAt', 'errorCode', 'reason', 'reply', 'interested', 'optedOut'].map(
        (k) => tCsv(k),
      ),
      ...recipients.map((r) => [
        r.name,
        r.phone,
        String(r.batch_no),
        tStatus(r.status),
        String(r.attempts),
        at(r.sent_at),
        at(r.delivered_at),
        at(r.read_at),
        at(r.replied_at),
        at(r.failed_at),
        r.error_code ?? '',
        r.error_reason ?? '',
        r.reply_text ?? '',
        yesNo(r.interested),
        yesNo(r.opted_out),
      ]),
    ];
    const slug = (campaign?.name ?? 'campaign').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'campaign';
    downloadCsv(`${slug}${batchFilter === 'all' ? '' : `-batch-${detail?.batches.find((b) => b.id === batchFilter)?.batch_no ?? ''}`}.csv`, toCsv(rows));
  }

  // ---- Filters ------------------------------------------------------------------------------------

  const batchItems = useMemo(() => {
    const items: Record<string, string> = { all: tRec('allBatches') };
    for (const b of detail?.batches ?? []) items[b.id] = tBatch('batchNo', { n: b.batch_no });
    return items;
  }, [detail?.batches, tRec, tBatch]);
  const statusItems = useMemo(() => {
    const items: Record<string, string> = { all: tRec('allStatuses') };
    for (const s of CAMPAIGN_RECIPIENT_STATUSES) items[s] = tStatus(s);
    items.interested = tRec('interested');
    return items;
  }, [tRec, tStatus]);

  if (notFound) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-3">
        <p className="text-sm text-muted-foreground">{t('notFound')}</p>
        <Button variant="outline" onClick={() => router.push('/wacrm/campaigns')}>
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
      </div>
    );
  }
  if (!detail || !campaign) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const c = campaign.counts;
  const status = getCampaignStatus(campaign.status);
  const done = Math.max(0, c.recipients - c.remaining);
  const pct = c.recipients > 0 ? Math.round((done / c.recipients) * 100) : 0;
  const canPause = campaign.status === 'active' || campaign.status === 'draft';
  const canCancel = campaign.status !== 'cancelled' && campaign.status !== 'completed';
  const retryAllCount = detail.retry.now + detail.retry.after;
  const running = campaign.status === 'active' || campaign.status === 'draft';
  // A batch whose time has passed (it goes within the minute). Only while the campaign runs: paused,
  // nothing goes; the Resume dialog speaks for a time that passed meanwhile.
  const notes = running
    ? scheduleNotes(
        detail.batches.map((b) => ({ entry: slotOf(b), gone: batchGone(b) })),
        localNow(campaign.timezone, new Date()),
      )
    : detail.batches.map(() => null);
  const upcoming = upcomingBatch(detail.batches);
  const editIndex = editTime ? detail.batches.findIndex((b) => b.id === editTime.id) : -1;

  return (
    <div className="space-y-6">
      {sending && (
        <div role="progressbar" aria-label={tStatus('sending')} className="fixed inset-x-0 top-0 z-40 h-0.5 overflow-hidden bg-muted">
          <div className="h-0.5 w-1/3 animate-pulse bg-primary" />
        </div>
      )}

      <button
        type="button"
        onClick={() => router.push('/wacrm/campaigns')}
        className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('back')}
      </button>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-2xl font-bold text-foreground">{campaign.name}</h1>
            {canAct && (
              <Button
                size="icon"
                variant="ghost"
                onClick={() => setRenaming(campaign.name)}
                disabled={busy}
                className="h-8 w-8 text-muted-foreground"
                title={t('rename')}
                aria-label={t('rename')}
              >
                <Pencil className="h-4 w-4" />
              </Button>
            )}
            <StatusBadge display={status} label={tStatus(status.label)} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('template', { name: campaign.template_name })} · {t('createdAt', { date: new Date(campaign.created_at).toLocaleString() })}
            {campaign.created_by_name ? ` ${t('createdBy', { name: campaign.created_by_name })}` : ''}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{tCampaigns('dailyCap', { ...detail.daily_cap })}</p>
        </div>
        {canAct && (
          <div className="flex flex-wrap items-center gap-2">
            {canPause && (
              <Button variant="outline" onClick={() => setConfirmAction('pause')} disabled={busy} className="border-border text-muted-foreground">
                <Pause className="h-4 w-4" />
                {t('pause')}
              </Button>
            )}
            {campaign.status === 'paused' && (
              <Button variant="outline" onClick={handleResume} disabled={busy} className="border-border text-muted-foreground">
                <Play className="h-4 w-4" />
                {t('resume')}
              </Button>
            )}
            <Button variant="outline" onClick={() => router.push(`/wacrm/campaigns/new?from=${campaign.id}`)} className="border-border text-muted-foreground">
              <Copy className="h-4 w-4" />
              {t('duplicate')}
            </Button>
            {canCancel && (
              <Button variant="outline" onClick={() => setConfirmAction('cancel')} disabled={busy} className="border-red-500/30 text-red-600 hover:bg-red-500/10">
                <XCircle className="h-4 w-4" />
                {t('cancel')}
              </Button>
            )}
          </div>
        )}
      </div>

      {detail.quality_alert && (
        <div className="flex gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4">
          <AlertTriangle className="h-5 w-5 shrink-0 text-red-600" />
          <div>
            <p className="text-sm font-medium text-red-600">{t('qualityTitle')}</p>
            <p className="mt-1 text-xs text-foreground">{t('qualityBody', { count: detail.quality_alert.count })}</p>
          </div>
        </div>
      )}
      {detail.waiting && (
        <div className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700">
          <AlertCircle className="h-4 w-4 shrink-0" />
          {t(`waiting.${detail.waiting}`)}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
        <StatCard label={t('stats.total')} value={c.recipients} icon={<Users className="h-4 w-4 text-foreground" />} color="bg-muted" />
        <StatCard label={t('stats.sent')} value={c.sent} icon={<Send className="h-4 w-4 text-blue-600" />} color="bg-blue-500/10" />
        <StatCard label={t('stats.delivered')} value={c.delivered} icon={<CheckCheck className="h-4 w-4 text-primary" />} color="bg-primary/10" />
        <StatCard label={t('stats.read')} value={c.read} icon={<Eye className="h-4 w-4 text-primary" />} color="bg-primary/10" />
        <StatCard label={t('stats.replied')} value={c.replied} icon={<MessageCircle className="h-4 w-4 text-purple-600" />} color="bg-purple-500/10" />
        <StatCard label={t('stats.failed')} value={c.failed} icon={<AlertCircle className="h-4 w-4 text-red-600" />} color="bg-red-500/10" />
        <StatCard label={t('stats.optedOut')} value={c.opted_out} icon={<Ban className="h-4 w-4 text-muted-foreground" />} color="bg-muted" />
        <StatCard label={t('stats.remaining')} value={c.remaining} icon={<Hourglass className="h-4 w-4 text-amber-600" />} color="bg-amber-500/10" />
      </div>

      <div className="rounded-xl border border-border bg-card p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-foreground">{t('progress', { done, total: c.recipients, remaining: c.remaining })}</span>
          <span className="tabular-nums text-muted-foreground">{pct}%</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
          <div className="h-2 rounded-full bg-primary transition-[width] duration-500" style={{ width: `${pct}%` }} />
        </div>
        {c.held > 0 && c.held_until && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="h-3.5 w-3.5" />
            {t('heldUntil', { count: c.held, date: new Date(c.held_until).toLocaleString() })}
          </p>
        )}
      </div>

      <ScheduleCard key={campaign.timezone} detail={detail} upcoming={upcoming} canAct={canAct} onSaved={setDetail} />

      <BatchTable
        batches={detail.batches}
        canSend={canAct}
        canEditTimes={canAct && (running || campaign.status === 'paused')}
        notes={notes}
        viewing={batchFilter === 'all' ? null : batchFilter}
        onView={(batchId) => setBatchFilter(batchId)}
        onSendNow={handleSendNow}
        onEditTime={setEditTime}
        sendingBatchId={sendingBatchId}
      />

      <div className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h3 className="text-sm font-medium text-foreground">
            {tRec('title')} <span className="text-muted-foreground">({recipients.length.toLocaleString()})</span>
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={batchFilter} items={batchItems} onValueChange={(v) => v && setBatchFilter(String(v))}>
              <SelectTrigger className="h-8 w-36 border-border bg-muted text-xs text-foreground">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(batchItems).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={statusFilter} items={statusItems} onValueChange={(v) => v && setStatusFilter(v as StatusFilter)}>
              <SelectTrigger className="h-8 w-36 border-border bg-muted text-xs text-foreground">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(statusItems).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {canAct && selected.size > 0 && (
              <Button size="sm" onClick={() => setRetryTarget({ all: false, count: selected.size })} className="h-8 bg-primary text-primary-foreground hover:bg-primary/90">
                <RotateCcw className="h-3.5 w-3.5" />
                {tRec('retrySelected', { count: selected.size })}
              </Button>
            )}
            {canAct && retryAllCount > 0 && campaign.status !== 'cancelled' && (
              <Button size="sm" variant="outline" onClick={() => setRetryTarget({ all: true, count: retryAllCount })} className="h-8 border-border text-muted-foreground">
                <RotateCcw className="h-3.5 w-3.5" />
                {tRec('retryAll', { count: retryAllCount })}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={handleExport} disabled={recipients.length === 0} className="h-8 border-border text-muted-foreground">
              <Download className="h-3.5 w-3.5" />
              {tRec('exportCsv')}
            </Button>
          </div>
        </div>
        <RecipientsTable
          recipients={recipients}
          selected={selected}
          canAct={canAct && campaign.status !== 'cancelled'}
          onToggle={(rid, checked) =>
            setSelected((prev) => {
              const next = new Set(prev);
              if (checked) next.add(rid);
              else next.delete(rid);
              return next;
            })
          }
          onToggleAll={(checked) => setSelected(checked ? new Set(recipients.filter(isRetryable).map((r) => r.id)) : new Set())}
          onMarkInvalid={handleMarkInvalid}
          onEditNumber={setEditing}
        />
      </div>

      <div className="rounded-xl border border-border bg-card p-4">
        <p className="mb-2 text-sm font-medium text-foreground">{t('cost')}</p>
        <CostBreakdown cost={detail.cost} loading={false} embedded />
      </div>

      {/* Send now, when the batch fits in today's limit. */}
      <Dialog open={confirmSend !== null} onOpenChange={(open) => !open && setConfirmSend(null)}>
        <DialogContent className="border-border bg-popover sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{tBatch('sendNow')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {confirmSend && tBatch('sendPrompt', { n: confirmSend.batch.batch_no, count: confirmSend.ready })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmSend(null)} className="border-border text-muted-foreground">
              {t('keep')}
            </Button>
            <Button
              onClick={() => {
                const b = confirmSend?.batch;
                setConfirmSend(null);
                if (b) doSend(b);
              }}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              <Send className="h-4 w-4" />
              {tBatch('sendNow')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Pause and Cancel ask first; Resume when a batch's time passed while paused. */}
      <Dialog open={confirmAction !== null} onOpenChange={(open) => !open && setConfirmAction(null)}>
        <DialogContent className="border-border bg-popover sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {confirmAction === 'cancel' ? t('cancel') : confirmAction === 'resume' ? t('resume') : t('pause')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {confirmAction === 'cancel'
                ? t('cancelPrompt')
                : confirmAction === 'resume'
                  ? t('resumePrompt', {
                      n: upcoming?.batch_no ?? 1,
                      date: upcoming?.scheduled_date ? `${dateLabel(upcoming.scheduled_date)} ${upcoming.scheduled_time ?? ''}` : '',
                    })
                  : t('pausePrompt')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmAction(null)} disabled={busy} className="border-border text-muted-foreground">
              {t('keep')}
            </Button>
            <Button
              onClick={() => confirmAction && runAction(confirmAction)}
              disabled={busy}
              className={confirmAction === 'cancel' ? 'bg-red-600 text-white hover:bg-red-600/90' : 'bg-primary text-primary-foreground hover:bg-primary/90'}
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <QuotaDialog
        numbers={quota}
        busy={busy || sendingBatchId !== null}
        onClose={() => {
          setQuota(null);
          setQuotaRetry(null);
        }}
        onSendOnly={(n) => quotaRetry?.(n)}
      />
      <RetryDialog
        target={retryTarget}
        busy={busy}
        onClose={() => setRetryTarget(null)}
        onRetry={(mode) => retryTarget && doRetry(mode, { all: retryTarget.all, ids: [...selected] })}
      />
      <EditNumberDialog
        store={editing ? { name: editing.name, phone: editing.phone } : null}
        busy={busy}
        onClose={() => setEditing(null)}
        onSave={handleEditNumber}
      />
      <RenameDialog name={renaming} busy={busy} onClose={() => setRenaming(null)} onSave={handleRename} />
      <EditTimeDialog
        batch={editTime ? { batchNo: editTime.batch_no, slot: slotOf(editTime), fallback: fallbackSlot(editTime) } : null}
        timezone={campaign.timezone}
        hasLater={editIndex >= 0 && detail.batches.slice(editIndex + 1).some((b) => !batchGone(b))}
        busy={busy}
        onClose={() => setEditTime(null)}
        onSave={saveTime}
      />
    </div>
  );
}

/**
 * The schedule's summary: when the next batch goes, and the time zone the times are in. A new zone
 * keeps each unsent batch's time of day (10:00 stays 10:00). Keyed by the saved zone, so it resets
 * after a save. Each batch's own time is changed in the batch table.
 */
function ScheduleCard({
  detail,
  upcoming,
  canAct,
  onSaved,
}: {
  detail: CampaignDetail;
  upcoming: CampaignBatch | null;
  canAct: boolean;
  onSaved: (d: CampaignDetail) => void;
}) {
  const t = useTranslations('Campaigns.detail.scheduleCard');
  const tSchedule = useTranslations('Campaigns.schedule');
  const c = detail.campaign;
  const [tz, setTz] = useState(c.timezone);
  const [saving, setSaving] = useState(false);
  const closed = c.status === 'cancelled' || c.status === 'completed';

  async function save() {
    setSaving(true);
    const { data, error } = await updateSchedule(c.id, { timezone: tz });
    setSaving(false);
    if (error || !data) {
      toast.error(t('failed', { error: error?.message ?? '' }));
      return;
    }
    toast.success(t('saved'));
    onSaved(data);
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <CalendarClock className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div>
            <p className="text-sm font-medium text-foreground">{t('title')}</p>
            <p className="text-xs text-muted-foreground">
              {!upcoming
                ? t('none')
                : upcoming.scheduled_date && upcoming.scheduled_time
                  ? t('next', { n: upcoming.batch_no, date: dateLabel(upcoming.scheduled_date), time: upcoming.scheduled_time })
                  : t('nextByHand', { n: upcoming.batch_no })}
            </p>
          </div>
        </div>
        {canAct && !closed && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-56">
              <label className="mb-1 block text-[11px] text-muted-foreground" title={t('timezoneHint')}>
                {tSchedule('timezone')}
              </label>
              <TimeZoneSelect value={tz} onChange={setTz} />
            </div>
            <Button size="sm" onClick={save} disabled={tz === c.timezone || saving} className="h-8 bg-primary text-primary-foreground hover:bg-primary/90">
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t('save')}
            </Button>
          </div>
        )}
      </div>
      {canAct && !closed && tz !== c.timezone && <p className="mt-2 text-xs text-muted-foreground">{t('timezoneHint')}</p>}
    </div>
  );
}
