'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { wacrmFetch } from '@wacrm/data/client';
import { Broadcast, BroadcastRecipient, RecipientStatus } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@wacrm/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@wacrm/components/ui/dropdown-menu';
import {
  ArrowLeft,
  Loader2,
  Users,
  Send,
  CheckCheck,
  Eye,
  AlertCircle,
  MessageCircle,
  Filter,
  Download,
  ChevronDown,
  Trash2,
  RotateCcw,
  CircleStop,
  FlaskConical,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  getBroadcastStatus,
  getRecipientStatus,
  RECIPIENT_STATUSES,
} from '@wacrm/lib/broadcast-status';
import { useTranslations } from 'next-intl';
import { CostBreakdown } from '@wacrm/components/broadcasts/cost-breakdown';

/** Refresh cadence while the background sender is working through the list. */
const POLL_INTERVAL_MS = 5_000;

const EXCLUSION_ORDER = ['opted_out', 'invalid', 'other_country', 'duplicate', 'demo'] as const;

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  color: string;
}

function StatCard({ label, value, total, icon, color }: StatCardProps) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div className={`flex h-8 w-8 items-center justify-center rounded-lg ${color}`}>
          {icon}
        </div>
        <span className="text-xs text-muted-foreground">{pct}%</span>
      </div>
      <p className="mt-3 text-2xl font-bold text-foreground">{value.toLocaleString()}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

interface FunnelStep {
  label: string;
  value: number;
  color: string;
}

/**
 * Pure-CSS funnel chart: decreasing-width rounded bars.
 * Width is relative to the largest step (typically Sent) so we
 * always render a full bar at the top and proportional tails.
 */
function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const t = useTranslations('Broadcasts.detail');
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <h3 className="mb-4 text-sm font-medium text-foreground">{t('funnel')}</h3>
      <div className="space-y-2">
        {steps.map((step) => {
          const pctOfMax = Math.max(5, Math.round((step.value / max) * 100));
          const pctOfSent =
            steps[0].value > 0
              ? Math.round((step.value / steps[0].value) * 100)
              : 0;
          return (
            <div key={step.label} className="flex items-center gap-3">
              <span className="w-20 shrink-0 text-xs text-muted-foreground">
                {step.label}
              </span>
              <div className="relative h-7 flex-1 rounded-full bg-muted">
                <div
                  className={`h-7 rounded-full ${step.color} transition-[width] duration-500`}
                  style={{ width: `${pctOfMax}%` }}
                />
                <span className="absolute inset-0 flex items-center px-3 text-xs font-medium text-foreground">
                  {step.value.toLocaleString()}
                  <span className="ml-2 text-muted-foreground/80">
                    ({pctOfSent}%)
                  </span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * CSV export helper — RFC 4180 quoting. Quote every field so
 * commas/newlines/quotes round-trip cleanly.
 */
function toCsv(rows: string[][]): string {
  const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(escape).join(',')).join('\n');
}

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * WACRM: a broadcast is delivered by TejoTime's background sender (the
 * same queue as WhatsApp Messaging, about one message a second), never by
 * this tab. So the CRM's "Resume sending" is gone: what is pending simply
 * goes out. What stays is "Retry failed", plus Send for a draft and Stop
 * for a broadcast still sending. Only a draft can be deleted: a sent
 * broadcast's messages are part of each store's WhatsApp history.
 */
export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail');
  const tStatus = useTranslations('Broadcasts.status');
  const tReasons = useTranslations('Broadcasts.wizard.selectAudience.excludedReasons');
  const broadcastId = params.id as string;

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  const [recipients, setRecipients] = useState<BroadcastRecipient[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<RecipientStatus | 'all'>(
    'all',
  );
  const [confirmAction, setConfirmAction] = useState<'delete' | 'send' | 'stop' | null>(null);
  const [acting, setActing] = useState<'delete' | 'send' | 'stop' | 'retry' | null>(null);

  const fetchData = useCallback(async () => {
    const [bc, recs] = await Promise.all([
      wacrmFetch<{ broadcast: Broadcast }>(`/broadcasts/${broadcastId}`),
      wacrmFetch<{ recipients: BroadcastRecipient[] }>(`/broadcasts/${broadcastId}/recipients`),
    ]);
    if (bc.error || !bc.data) {
      setError(bc.error?.status === 404 ? t('notFound') : (bc.error?.message ?? t('notFound')));
    } else {
      setError(null);
      setBroadcast(bc.data.broadcast);
      if (recs.data) setRecipients(recs.data.recipients);
    }
    setLoading(false);
  }, [broadcastId, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Follow the sender while it works, only while this tab is visible.
  const isSending = broadcast?.status === 'sending';
  useEffect(() => {
    if (!isSending) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') fetchData();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isSending, fetchData]);

  const filteredRecipients = useMemo(
    () =>
      statusFilter === 'all'
        ? recipients
        : recipients.filter((r) => r.status === statusFilter),
    [recipients, statusFilter],
  );

  function handleExport() {
    if (!broadcast) return;
    const header = [
      t('table.contact'),
      t('table.phone'),
      t('table.status'),
      t('table.sent'),
      t('table.delivered'),
      t('table.read'),
      t('table.error'),
    ];
    const rows = recipients.map((r) => [
      r.contact?.name ?? '',
      r.phone ?? r.contact?.phone ?? '',
      r.status,
      r.sent_at ?? '',
      r.delivered_at ?? '',
      r.read_at ?? '',
      r.error_message ?? '',
    ]);
    const csv = toCsv([header, ...rows]);
    const safeName = broadcast.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  /** The failed messages go back in this broadcast's queue (a store that opted out since is skipped). */
  async function handleRetry() {
    setActing('retry');
    const { data, error: retryErr } = await wacrmFetch<{
      broadcast: Broadcast;
      retried: number;
      skipped: number;
    }>(`/broadcasts/${broadcastId}/retry-failed`, { method: 'POST' });
    setActing(null);
    if (retryErr || !data) {
      toast.error(t('toastRetryFailed', { error: retryErr?.message ?? t('unknownError') }));
      return;
    }
    if (data.retried > 0) toast.success(t('toastRetryStarted', { count: data.retried }));
    if (data.skipped > 0) toast.warning(t('toastRetrySkipped', { count: data.skipped }));
    await fetchData();
  }

  /** A draft goes to its audience as it is now, with what it was saved with. */
  async function handleSendDraft() {
    setActing('send');
    const { error: sendErr } = await wacrmFetch(`/broadcasts/${broadcastId}/send`, {
      method: 'POST',
    });
    setActing(null);
    setConfirmAction(null);
    if (sendErr) {
      toast.error(t('toastSendFailed', { error: sendErr.message }));
      return;
    }
    toast.success(t('toastSendStarted'));
    await fetchData();
  }

  /** What is still queued is cancelled; a message already on its way still goes. */
  async function handleStop() {
    setActing('stop');
    const { error: stopErr } = await wacrmFetch(`/broadcasts/${broadcastId}/cancel`, {
      method: 'POST',
    });
    setActing(null);
    setConfirmAction(null);
    if (stopErr) {
      toast.error(t('toastStopFailed', { error: stopErr.message }));
      return;
    }
    toast.success(t('toastStopped'));
    await fetchData();
  }

  async function handleDelete() {
    setActing('delete');
    const { error: delErr } = await wacrmFetch(`/broadcasts/${broadcastId}`, {
      method: 'DELETE',
    });
    setActing(null);
    if (delErr) {
      setConfirmAction(null);
      toast.error(t('toastFailedDelete', { error: delErr.message }));
      return;
    }
    toast.success(t('toastDeleted'));
    router.push('/wacrm/broadcasts');
  }

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !broadcast) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-600">{error ?? t('notFound')}</p>
        <Button variant="outline" onClick={() => router.push('/wacrm/broadcasts')}>
          {t('backToBroadcasts')}
        </Button>
      </div>
    );
  }

  const status = getBroadcastStatus(broadcast.status);
  const isDraft = broadcast.status === 'draft' || broadcast.status === 'scheduled';
  const retryableCount = broadcast.failed_count;

  const excludedParts = broadcast.excluded
    ? EXCLUSION_ORDER.filter((reason) => (broadcast.excluded?.[reason] ?? 0) > 0).map((reason) =>
        tReasons(reason, { count: broadcast.excluded?.[reason] ?? 0 }),
      )
    : [];
  const excludedTotal = broadcast.excluded
    ? EXCLUSION_ORDER.reduce((sum, reason) => sum + (broadcast.excluded?.[reason] ?? 0), 0)
    : 0;

  const funnelSteps: FunnelStep[] = [
    { label: t('stats.sent'), value: broadcast.sent_count, color: 'bg-primary' },
    { label: t('stats.delivered'), value: broadcast.delivered_count, color: 'bg-teal-500' },
    { label: t('stats.read'), value: broadcast.read_count, color: 'bg-blue-500' },
    { label: t('stats.replied'), value: broadcast.replied_count, color: 'bg-indigo-500' },
  ];

  const confirmPrompt =
    confirmAction === 'delete'
      ? t('deletePrompt')
      : confirmAction === 'send'
        ? t('sendPrompt')
        : t('stopPrompt');
  const onConfirm =
    confirmAction === 'delete' ? handleDelete : confirmAction === 'send' ? handleSendDraft : handleStop;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-4">
          <Button
            variant="outline"
            size="icon"
            onClick={() => router.push('/wacrm/broadcasts')}
            className="border-border"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-2xl font-bold text-foreground">{broadcast.name}</h1>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.classes}`}
              >
                {tStatus(status.label)}
              </span>
              {broadcast.test_mode && (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-500"
                  title={t('testModeTitle')}
                >
                  <FlaskConical className="h-3 w-3" />
                  {t('testMode')}
                </span>
              )}
            </div>
            <div className="mt-1 flex items-center gap-3 text-sm text-muted-foreground">
              <span>{t('template', { name: broadcast.template_name })}</span>
              <span>-</span>
              <span>
                {t('createdAt', { date: new Date(broadcast.created_at).toLocaleDateString() })}
              </span>
            </div>
          </div>
        </div>

        {/* Inline-confirm pattern, as the pipeline-settings "Delete
            Pipeline" flow. */}
        {confirmAction ? (
          <div
            className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm ${
              confirmAction === 'send'
                ? 'border-primary/30 bg-primary/10'
                : 'border-red-500/30 bg-red-500/10'
            }`}
          >
            <span className={confirmAction === 'send' ? 'text-foreground' : 'text-red-500'}>
              {confirmPrompt}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmAction(null)}
              disabled={acting !== null}
              className="h-7 border-border bg-transparent text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              onClick={onConfirm}
              disabled={acting !== null}
              className={`h-7 disabled:opacity-50 ${
                confirmAction === 'send'
                  ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                  : 'bg-red-600 text-white hover:bg-red-700'
              }`}
            >
              {acting === confirmAction ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : confirmAction === 'delete' ? (
                t('confirm')
              ) : confirmAction === 'send' ? (
                t('sendNow')
              ) : (
                t('stopSending')
              )}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {isDraft && (
              <Button
                size="sm"
                onClick={() => setConfirmAction('send')}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                <Send className="h-3.5 w-3.5" />
                {t('sendNow')}
              </Button>
            )}
            {broadcast.status === 'sending' && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmAction('stop')}
                className="border-red-500/30 bg-transparent text-red-600 hover:bg-red-500/10"
              >
                <CircleStop className="h-3.5 w-3.5" />
                {t('stopSending')}
              </Button>
            )}
            {isDraft && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmAction('delete')}
                title={t('deleteHover')}
                className="border-red-500/30 bg-transparent text-red-600 hover:bg-red-500/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t('delete')}
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Why a sending broadcast is not moving (as in WhatsApp Messaging's History). */}
      {broadcast.waiting && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-500">
          {t(`waiting.${broadcast.waiting}`)}
        </div>
      )}

      {isDraft && (
        <div className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
          {t('draftHint')}
        </div>
      )}

      {/* Retry failed. Only rendered when something failed and the
          broadcast is not still going. */}
      {retryableCount > 0 && broadcast.status !== 'sending' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
          <div className="text-sm">
            <p className="font-medium text-foreground">{t('resumeTitle')}</p>
            <p className="mt-0.5 text-muted-foreground">
              {t('resumeHint', { count: retryableCount })}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleRetry}
            disabled={acting !== null}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {acting === 'retry' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCcw className="h-3.5 w-3.5" />
            )}
            {t('retryFailed', { count: retryableCount })}
          </Button>
        </div>
      )}

      {/* Stats — 6 cards: Total / Sent / Delivered / Read / Replied / Failed */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label={t('stats.totalRecipients')}
          value={broadcast.total_recipients}
          total={broadcast.total_recipients}
          icon={<Users className="h-4 w-4" />}
          color="bg-muted text-muted-foreground"
        />
        <StatCard
          label={t('stats.sent')}
          value={broadcast.sent_count}
          total={broadcast.total_recipients}
          icon={<Send className="h-4 w-4" />}
          color="bg-primary/10 text-primary"
        />
        <StatCard
          label={t('stats.delivered')}
          value={broadcast.delivered_count}
          total={broadcast.total_recipients}
          icon={<CheckCheck className="h-4 w-4" />}
          color="bg-teal-500/10 text-teal-600"
        />
        <StatCard
          label={t('stats.read')}
          value={broadcast.read_count}
          total={broadcast.total_recipients}
          icon={<Eye className="h-4 w-4" />}
          color="bg-blue-500/10 text-blue-600"
        />
        <StatCard
          label={t('stats.replied')}
          value={broadcast.replied_count}
          total={broadcast.total_recipients}
          icon={<MessageCircle className="h-4 w-4" />}
          color="bg-indigo-500/10 text-indigo-600"
        />
        <StatCard
          label={t('stats.failed')}
          value={broadcast.failed_count}
          total={broadcast.total_recipients}
          icon={<AlertCircle className="h-4 w-4" />}
          color="bg-red-500/10 text-red-600"
        />
      </div>

      {/* Who the send left out, and the messages still waiting / skipped. */}
      {(excludedTotal > 0 || broadcast.pending_count > 0 || broadcast.skipped_count > 0) && (
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
          {broadcast.pending_count > 0 && (
            <span>{t('pendingLine', { count: broadcast.pending_count })}</span>
          )}
          {broadcast.skipped_count > 0 && (
            <span>{t('skippedLine', { count: broadcast.skipped_count })}</span>
          )}
          {excludedTotal > 0 && (
            <span>
              {t('excludedLine', { count: excludedTotal, reasons: excludedParts.join(', ') })}
            </span>
          )}
        </div>
      )}

      {/* What Meta has charged: the delivered messages, in US dollars with GST (client, 2026-12-03). */}
      {broadcast.cost && <CostBreakdown cost={broadcast.cost} testMode={broadcast.test_mode} />}

      <FunnelChart steps={funnelSteps} />

      {/* Recipients Table */}
      <div className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium text-foreground">
            {statusFilter !== 'all'
              ? t('recipientsHeader', { filtered: filteredRecipients.length, total: recipients.length })
              : t('recipientsHeaderAll', { total: recipients.length })}
          </h2>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-border text-muted-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="h-3.5 w-3.5" />
                {statusFilter === 'all'
                  ? t('allStatuses')
                  : tStatus(getRecipientStatus(statusFilter).label)}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="border-border bg-popover">
                <DropdownMenuItem
                  onClick={() => setStatusFilter('all')}
                  className={
                    statusFilter === 'all' ? 'text-primary' : 'text-popover-foreground'
                  }
                >
                  {t('allStatuses')}
                </DropdownMenuItem>
                {RECIPIENT_STATUSES.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={
                      statusFilter === s
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    }
                  >
                    {tStatus(getRecipientStatus(s).label)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={recipients.length === 0}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <Download className="h-3.5 w-3.5" />
              {t('exportCsv')}
            </Button>
          </div>
        </div>

        {filteredRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <p className="text-sm text-muted-foreground">
              {recipients.length === 0
                ? isDraft
                  ? t('noRecipientsDraft')
                  : t('noRecipients')
                : t('noRecipientsFilter')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="text-muted-foreground">{t('table.contact')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.phone')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.status')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.sent')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.delivered')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.read')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.error')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRecipients.map((recipient) => {
                  const rStatus = getRecipientStatus(recipient.status);
                  return (
                    <TableRow key={recipient.id} className="border-border">
                      <TableCell className="font-medium text-foreground">
                        {/* A number typed into the wizard has no store behind it (docs/wacrm.md §8). */}
                        {recipient.typed_number ? (
                          <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                            {t('typedNumber')}
                          </span>
                        ) : (
                          (recipient.contact?.name ?? t('unknownContact'))
                        )}
                        {/* Only when it differs from the name, which is usually the store's name. */}
                        {recipient.contact?.company &&
                          recipient.contact.company.trim() !== (recipient.contact.name ?? '').trim() && (
                          <span className="block text-xs font-normal text-muted-foreground">
                            {recipient.contact.company}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.phone ?? recipient.contact?.phone ?? '-'}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {tStatus(rStatus.label)}
                        </span>
                        {/* What they answered: for a typed number, the only place it shows. */}
                        {recipient.reply_text && (
                          <span
                            className="mt-1 block max-w-xs truncate text-xs text-muted-foreground"
                            title={recipient.reply_text}
                          >
                            “{recipient.reply_text}”
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.sent_at
                          ? new Date(recipient.sent_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.delivered_at
                          ? new Date(recipient.delivered_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.read_at
                          ? new Date(recipient.read_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell
                        className="max-w-xs truncate text-xs text-red-600"
                        title={recipient.error_message ?? undefined}
                      >
                        {recipient.error_message ?? '-'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
