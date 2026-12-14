'use client';

import { useTranslations } from 'next-intl';
import { CalendarClock, Eye, Hand, Info, Loader2, Pencil, Send } from 'lucide-react';
import type { CampaignBatch } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@wacrm/components/ui/table';
import { getBatchStatus } from '@wacrm/lib/campaign-status';
import type { ScheduleNote } from '@wacrm/lib/campaign-schedule';
import { StatusBadge } from './status-badge';
import { dateLabel, useNoteText } from './batch-schedule';

/** Has the batch started (or finished)? Its time can't be changed then. */
export function batchGone(b: CampaignBatch): boolean {
  return b.started_at !== null || b.status === 'done' || b.status === 'cancelled';
}

/**
 * The campaign's batches, in order, each with the date and time it goes by itself (or "By hand").
 * "Send now" is on every batch with a store ready (`ready`): batches don't wait for each other
 * (client 2026-12-14; it used to be on the next batch only). The daily limit still holds, through the
 * page's "Send only N now". A batch not yet started can have its time changed.
 */
export function BatchTable({
  batches,
  canSend,
  canEditTimes,
  notes,
  viewing,
  onView,
  onSendNow,
  onEditTime,
  sendingBatchId,
}: {
  batches: CampaignBatch[];
  canSend: boolean;
  /** The owner may change times: the campaign is still running or paused. */
  canEditTimes: boolean;
  /** Why a batch may not go at its time, per batch (scheduleNotes). */
  notes: (ScheduleNote | null)[];
  /** The batch the stores table is showing, if one. */
  viewing: string | null;
  onView: (batchId: string) => void;
  onSendNow: (batch: CampaignBatch) => void;
  onEditTime: (batch: CampaignBatch) => void;
  sendingBatchId: string | null;
}) {
  const t = useTranslations('Campaigns.batchTable');
  const tSchedule = useTranslations('Campaigns.schedule');
  const tStatus = useTranslations('Campaigns.status');
  const noteText = useNoteText();
  return (
    <div className="rounded-xl border border-border bg-card">
      <h3 className="border-b border-border px-4 py-3 text-sm font-medium text-foreground">{t('title')}</h3>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              <TableHead className="text-muted-foreground">{t('batch')}</TableHead>
              <TableHead className="text-right text-muted-foreground">{t('contacts')}</TableHead>
              <TableHead className="text-muted-foreground">{t('status')}</TableHead>
              <TableHead className="text-muted-foreground">{t('scheduled')}</TableHead>
              <TableHead className="hidden text-muted-foreground md:table-cell">{t('sentDate')}</TableHead>
              <TableHead className="hidden text-muted-foreground lg:table-cell">{t('counts')}</TableHead>
              <TableHead className="text-right text-muted-foreground">{t('remaining')}</TableHead>
              <TableHead className="text-right text-muted-foreground">{t('actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {batches.map((b, i) => {
              const status = getBatchStatus(b.status);
              const canSendThis = b.ready > 0;
              const c = b.counts;
              const note = notes[i];
              return (
                <TableRow key={b.id} className={`border-border ${viewing === b.id ? 'bg-primary/5' : ''}`}>
                  <TableCell className="font-medium text-foreground">
                    {t('batchNo', { n: b.batch_no })}
                    {b.is_retry && (
                      <span className="ml-1.5 rounded-full border border-border px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                        {t('retryBatch')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-muted-foreground">{c.recipients.toLocaleString()}</TableCell>
                  <TableCell>
                    <StatusBadge display={status} label={tStatus(status.label)} />
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-0.5">
                      <div className="flex items-center gap-1">
                        {b.scheduled_date && b.scheduled_time ? (
                          <span className="flex items-center gap-1 whitespace-nowrap text-sm text-foreground">
                            <CalendarClock className="h-3.5 w-3.5 text-primary" />
                            {dateLabel(b.scheduled_date)} {b.scheduled_time}
                          </span>
                        ) : (
                          <span className="flex items-center gap-1 whitespace-nowrap text-sm text-muted-foreground">
                            <Hand className="h-3.5 w-3.5" />
                            {tSchedule('byHand')}
                          </span>
                        )}
                        {canEditTimes && !batchGone(b) && (
                          <Button
                            size="icon"
                            variant="ghost"
                            onClick={() => onEditTime(b)}
                            className="h-7 w-7 text-muted-foreground"
                            title={t('editTime')}
                            aria-label={`${t('editTime')}: ${t('batchNo', { n: b.batch_no })}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                      {note && (
                        <span className="flex max-w-56 items-start gap-1 text-[11px] text-amber-700">
                          <Info className="mt-px h-3 w-3 shrink-0" />
                          {noteText(note, false)}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground md:table-cell">
                    {b.started_at ? new Date(b.started_at).toLocaleString() : '—'}
                  </TableCell>
                  <TableCell className="hidden tabular-nums text-muted-foreground lg:table-cell">
                    {[c.sent, c.delivered, c.read, c.replied, c.failed].map((n) => n.toLocaleString()).join(' · ')}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums text-foreground">{c.remaining.toLocaleString()}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1.5">
                      {canSendThis && canSend && (
                        <Button
                          size="sm"
                          onClick={() => onSendNow(b)}
                          disabled={sendingBatchId !== null}
                          className="bg-primary text-primary-foreground hover:bg-primary/90"
                        >
                          {sendingBatchId === b.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                          {t('sendNow')}
                        </Button>
                      )}
                      <Button size="sm" variant="outline" onClick={() => onView(b.id)} className="border-border text-muted-foreground">
                        <Eye className="h-3.5 w-3.5" />
                        {t('view')}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
