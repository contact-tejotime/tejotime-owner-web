'use client';

import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import type { BroadcastCost } from '@wacrm/types';
import { cn } from '@wacrm/lib/utils';

/**
 * Meta's charge for a broadcast, in US dollars with GST (client, 2026-12-03; docs/wacrm.md §8,
 * "Cost"). The backend works it out (lib/whatsapp-cost.ts); this only shows it. Used on the Send
 * step (an estimate for every message) and on a broadcast's page (its delivered messages).
 */

/** US dollars. Under $1 keeps up to 4 decimals: one message is about a cent. */
export function formatUsd(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: amount !== 0 && Math.abs(amount) < 1 ? 4 : 2,
  }).format(amount);
}

/** "2026-10-01" as "1 Oct 2026", read as a calendar date (no time zone shift). */
function rateCardDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

interface CostBreakdownProps {
  cost: BroadcastCost | null;
  loading?: boolean;
  /** Inside another card (the Send step's summary): no border or background of its own. */
  embedded?: boolean;
  /** Sent in test mode: every message went to the test number. */
  testMode?: boolean;
  className?: string;
}

export function CostBreakdown({ cost, loading, embedded, testMode, className }: CostBreakdownProps) {
  const t = useTranslations('Broadcasts.cost');
  const estimate = cost?.basis !== 'delivered';
  const title = estimate ? t('titleEstimate') : t('title');

  return (
    <div className={cn(embedded ? 'border-t border-border pt-3' : 'rounded-xl border border-border bg-card p-4', className)}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
        ) : cost ? (
          <p className="text-base font-semibold tabular-nums text-foreground">{formatUsd(cost.totalUsd)}</p>
        ) : (
          <p className="text-sm text-muted-foreground">—</p>
        )}
      </div>

      {!loading && cost && (
        <>
          {cost.lines.length > 0 ? (
            <dl className="mt-2 space-y-1 text-sm">
              {cost.lines.map((line) => (
                <div key={line.market} className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">
                    {t('line', { market: line.market, count: line.messages, rate: formatUsd(line.rateUsd) })}
                  </dt>
                  <dd className="tabular-nums text-foreground">{formatUsd(line.amountUsd)}</dd>
                </div>
              ))}
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">{t('gst', { percent: cost.gstPercent })}</dt>
                <dd className="tabular-nums text-foreground">{formatUsd(cost.gstUsd)}</dd>
              </div>
              <div className="flex justify-between gap-3 border-t border-border pt-1 font-medium">
                <dt className="text-foreground">{t('total')}</dt>
                <dd className="tabular-nums text-foreground">{formatUsd(cost.totalUsd)}</dd>
              </div>
            </dl>
          ) : (
            !estimate && cost.messages === 0 && <p className="mt-2 text-xs text-muted-foreground">{t('nothingDelivered')}</p>
          )}
          {cost.unpriced > 0 && <p className="mt-2 text-xs text-amber-600">{t('unpriced', { count: cost.unpriced })}</p>}
          {testMode && <p className="mt-2 text-xs text-muted-foreground">{t('testMode')}</p>}
          <p className="mt-2 text-xs text-muted-foreground">
            {estimate
              ? t('noteEstimate', { category: cost.category, date: rateCardDate(cost.rateCard) })
              : t('noteDelivered', { category: cost.category, date: rateCardDate(cost.rateCard) })}
          </p>
        </>
      )}
    </div>
  );
}
