'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Layers, Loader2, Plus } from 'lucide-react';
import type { Campaign, CampaignDailyCap } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@wacrm/components/ui/table';
import { GatedButton } from '@wacrm/components/ui/gated-button';
import { useCan } from '@wacrm/hooks/use-can';
import { StatusBadge } from '@wacrm/components/campaigns/status-badge';
import { getCampaignStatus } from '@wacrm/lib/campaign-status';
import { listCampaigns } from '@wacrm/lib/campaigns';

/** Refresh while any campaign has messages on their way; slower otherwise, for webhook statuses. */
const POLL_SENDING_MS = 5_000;
const POLL_IDLE_MS = 30_000;

/**
 * Campaigns (docs/wacrm.md "Campaigns"): one template to many stores, a batch at a time. Directly
 * below Broadcasts in the sidebar; Broadcasts is unchanged and never lists a campaign's sends.
 */
export default function CampaignsPage() {
  const router = useRouter();
  const t = useTranslations('Campaigns.page');
  const tCampaigns = useTranslations('Campaigns');
  const tStatus = useTranslations('Campaigns.status');
  const tGate = useTranslations('GatedButton');
  const canCreate = useCan('send-messages');
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [cap, setCap] = useState<CampaignDailyCap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error: e } = await listCampaigns();
    if (e || !data) setError(e?.message ?? t('errorLoad'));
    else {
      setCampaigns(data.campaigns);
      setCap(data.daily_cap);
      setError(null);
    }
    setLoading(false);
  }, [t]);

  useEffect(() => {
    load();
  }, [load]);

  const sending = useMemo(() => campaigns.some((c) => c.counts.in_flight > 0), [campaigns]);
  const live = useMemo(() => campaigns.some((c) => c.status === 'active' || c.status === 'draft'), [campaigns]);

  // Polls only while the tab is visible, and catches up the moment it is shown again.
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

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-600">{error}</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          {t('retry')}
        </Button>
      </div>
    );
  }

  const newButton = (className: string) => (
    <GatedButton
      canAct={canCreate}
      gateReason={tGate('reasons.createCampaigns')}
      onClick={() => router.push('/wacrm/campaigns/new')}
      className={`bg-primary text-primary-foreground hover:bg-primary/90 ${className}`}
    >
      <Plus className="h-4 w-4" />
      {t('newCampaign')}
    </GatedButton>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
          {cap && <p className="mt-1 text-xs text-muted-foreground">{tCampaigns('dailyCap', { ...cap })}</p>}
        </div>
        {newButton('')}
      </div>

      {campaigns.length === 0 ? (
        <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-border bg-card px-6 text-center">
          <Layers className="mb-3 h-10 w-10 text-muted-foreground" />
          <p className="text-sm font-medium text-foreground">{t('noCampaignsYet')}</p>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">{t('createFirst')}</p>
          {newButton('mt-4')}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="text-muted-foreground">{t('table.name')}</TableHead>
                <TableHead className="hidden text-muted-foreground md:table-cell">{t('table.template')}</TableHead>
                <TableHead className="text-right text-muted-foreground">{t('table.contacts')}</TableHead>
                <TableHead className="hidden text-right text-muted-foreground sm:table-cell">{t('table.batches')}</TableHead>
                <TableHead className="hidden text-right text-muted-foreground lg:table-cell">{t('table.sent')}</TableHead>
                <TableHead className="hidden text-right text-muted-foreground lg:table-cell">{t('table.delivered')}</TableHead>
                <TableHead className="hidden text-right text-muted-foreground lg:table-cell">{t('table.failed')}</TableHead>
                <TableHead className="text-right text-muted-foreground">{t('table.remaining')}</TableHead>
                <TableHead className="text-muted-foreground">{t('table.status')}</TableHead>
                <TableHead className="hidden text-muted-foreground sm:table-cell">{t('table.created')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaigns.map((c) => {
                const status = getCampaignStatus(c.status);
                return (
                  <TableRow
                    key={c.id}
                    className="cursor-pointer border-border hover:bg-muted/50"
                    onClick={() => router.push(`/wacrm/campaigns/${c.id}`)}
                  >
                    <TableCell className="font-medium text-foreground">{c.name}</TableCell>
                    <TableCell className="hidden text-muted-foreground md:table-cell">{c.template_name}</TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">{c.counts.recipients.toLocaleString()}</TableCell>
                    <TableCell className="hidden text-right tabular-nums text-muted-foreground sm:table-cell">
                      {t('batchesDone', { done: c.batches_done, total: c.batches_total })}
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell">{c.counts.sent.toLocaleString()}</TableCell>
                    <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell">{c.counts.delivered.toLocaleString()}</TableCell>
                    <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell">{c.counts.failed.toLocaleString()}</TableCell>
                    <TableCell className="text-right font-medium tabular-nums text-foreground">{c.counts.remaining.toLocaleString()}</TableCell>
                    <TableCell>
                      <StatusBadge display={status} label={tStatus(status.label)} />
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground sm:table-cell">{new Date(c.created_at).toLocaleDateString()}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
