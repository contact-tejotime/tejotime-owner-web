'use client';

import { useTranslations } from 'next-intl';
import { Ban, Pencil, Star } from 'lucide-react';
import type { CampaignRecipient } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Checkbox } from '@wacrm/components/ui/checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@wacrm/components/ui/table';
import { getCampaignRecipientStatus } from '@wacrm/lib/campaign-status';
import { StatusBadge } from './status-badge';

/** A row that "Retry selected" can take: failed, and not ruled out for good. */
export const isRetryable = (r: CampaignRecipient) =>
  (r.status === 'failed' || r.status === 'undeliverable') && r.retry.kind !== 'never';

/**
 * The stores of the campaign (or of one batch): status, when it was sent, Meta's error code and
 * the reason in plain words, and what the store replied. A failed store can be ticked for a retry
 * when the rules allow one; a bad number offers Mark invalid and Edit number instead.
 */
export function RecipientsTable({
  recipients,
  selected,
  onToggle,
  onToggleAll,
  canAct,
  onMarkInvalid,
  onEditNumber,
}: {
  recipients: CampaignRecipient[];
  selected: ReadonlySet<string>;
  onToggle: (id: string, checked: boolean) => void;
  onToggleAll: (checked: boolean) => void;
  canAct: boolean;
  onMarkInvalid: (r: CampaignRecipient) => void;
  onEditNumber: (r: CampaignRecipient) => void;
}) {
  const t = useTranslations('Campaigns.recipients');
  const tStatus = useTranslations('Campaigns.status');
  const retryable = recipients.filter(isRetryable);
  const allTicked = retryable.length > 0 && retryable.every((r) => selected.has(r.id));

  if (recipients.length === 0) {
    return <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t('noRecipients')}</p>;
  }

  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="border-border hover:bg-transparent">
            <TableHead className="w-8">
              {canAct && retryable.length > 0 && (
                <Checkbox checked={allTicked} onCheckedChange={(c) => onToggleAll(c === true)} aria-label={t('selectAllFailed')} />
              )}
            </TableHead>
            <TableHead className="text-muted-foreground">{t('table.name')}</TableHead>
            <TableHead className="hidden text-muted-foreground md:table-cell">{t('table.phone')}</TableHead>
            <TableHead className="hidden text-muted-foreground sm:table-cell">{t('table.batch')}</TableHead>
            <TableHead className="text-muted-foreground">{t('table.status')}</TableHead>
            <TableHead className="hidden text-muted-foreground lg:table-cell">{t('table.sentAt')}</TableHead>
            <TableHead className="hidden text-muted-foreground md:table-cell">{t('table.errorCode')}</TableHead>
            <TableHead className="text-muted-foreground">{t('table.reason')}</TableHead>
            <TableHead className="hidden text-muted-foreground lg:table-cell">{t('table.reply')}</TableHead>
            <TableHead className="text-right text-muted-foreground">{t('table.actions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {recipients.map((r) => {
            const status = getCampaignRecipientStatus(r.status);
            const canRetry = isRetryable(r);
            const hint =
              r.status === 'failed' || r.status === 'undeliverable'
                ? t(`retryHint.${r.retry.reason}`, { date: r.retry.at ? new Date(r.retry.at).toLocaleString() : '' })
                : r.not_before
                  ? t('retryHint.wait_24h', { date: new Date(r.not_before).toLocaleString() })
                  : '';
            return (
              <TableRow key={r.id} className="border-border">
                <TableCell>
                  {canAct && canRetry && (
                    <Checkbox
                      checked={selected.has(r.id)}
                      onCheckedChange={(c) => onToggle(r.id, c === true)}
                      aria-label={t('selectRow', { name: r.name })}
                    />
                  )}
                </TableCell>
                <TableCell className="max-w-48 text-foreground">
                  <span className="block truncate">{r.name}</span>
                  <span className="mt-0.5 flex flex-wrap gap-1">
                    {r.interested && (
                      <span className="inline-flex items-center gap-0.5 rounded-full border border-purple-500/20 bg-purple-500/10 px-1.5 py-0.5 text-[10px] text-purple-600">
                        <Star className="h-2.5 w-2.5" />
                        {t('interested')}
                      </span>
                    )}
                    {r.opted_out && (
                      <span className="inline-flex items-center gap-0.5 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        <Ban className="h-2.5 w-2.5" />
                        {t('optedOut')}
                      </span>
                    )}
                  </span>
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-muted-foreground md:table-cell">{r.phone}</TableCell>
                <TableCell className="hidden tabular-nums text-muted-foreground sm:table-cell">{r.batch_no}</TableCell>
                <TableCell>
                  <StatusBadge display={status} label={tStatus(status.label)} />
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-xs text-muted-foreground lg:table-cell">
                  {r.sent_at ? new Date(r.sent_at).toLocaleString() : '—'}
                </TableCell>
                <TableCell className="hidden font-mono text-xs text-muted-foreground md:table-cell">{r.error_code ?? '—'}</TableCell>
                <TableCell className="max-w-64 text-xs">
                  {r.error_reason && <span className="block text-red-600">{r.error_reason}</span>}
                  {hint && <span className="block text-muted-foreground">{hint}</span>}
                  {!r.error_reason && !hint && <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell className="hidden max-w-56 text-xs text-foreground lg:table-cell">
                  <span className="line-clamp-2 break-words">{r.reply_text ?? '—'}</span>
                </TableCell>
                <TableCell className="text-right">
                  {canAct && (r.retry.action === 'mark_invalid' || r.status === 'undeliverable') && (
                    <div className="flex items-center justify-end gap-1">
                      {!r.invalid && (
                        <Button size="sm" variant="outline" onClick={() => onMarkInvalid(r)} className="h-7 border-border px-2 text-xs text-muted-foreground">
                          <Ban className="h-3 w-3" />
                          {t('markInvalid')}
                        </Button>
                      )}
                      <Button size="sm" variant="outline" onClick={() => onEditNumber(r)} className="h-7 border-border px-2 text-xs text-muted-foreground">
                        <Pencil className="h-3 w-3" />
                        {t('editNumber')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
