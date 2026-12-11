'use client';

import { useEffect, useState } from 'react';
import { estimateBroadcast, type AudienceConfig } from '@wacrm/lib/broadcast-audience';
import { BroadcastCost, MessageTemplate } from '@wacrm/types';
import { CostBreakdown, formatInr } from './cost-breakdown';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@wacrm/components/ui/dialog';
import { ArrowLeft, Send, Loader2, Users, Save } from 'lucide-react';
import { useTranslations } from 'next-intl';

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  onSend: () => void;
  onSaveDraft?: () => void;
  onBack: () => void;
  /** WACRM: one request queues the whole broadcast, so there is no per-message progress here. */
  isProcessing: boolean;
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  template,
  audience,
  onSend,
  onSaveDraft,
  onBack,
  isProcessing,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const tCost = useTranslations('Broadcasts.cost');
  const [showConfirm, setShowConfirm] = useState(false);
  const [cost, setCost] = useState<BroadcastCost | null>(null);
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  // Of the reach, the typed numbers that are not stores (each typed store counts as a store).
  const [typedReach, setTypedReach] = useState<number>(0);
  const [loadingReach, setLoadingReach] = useState(true);

  useEffect(() => {
    async function calculateReach() {
      setLoadingReach(true);
      try {
        // The stores that will get it: the audience minus opted-out, invalid and duplicate numbers;
        // and what Meta would charge for them at this template's category (client, 2026-12-03).
        const estimate = await estimateBroadcast(audience, template.id);
        setEstimatedReach(estimate.count);
        setTypedReach((estimate.typed ?? []).filter((v) => v.status === 'ok').length);
        setCost(estimate.cost);
      } catch {
        setEstimatedReach(0);
        setTypedReach(0);
        setCost(null);
      } finally {
        setLoadingReach(false);
      }
    }

    calculateReach();
  }, [audience, template.id]);

  // Stores ticked one by one in the Audience step's list are a pick, not "All contacts". The
  // wizard has no other audience (client, 2026-12-03: no tags or custom fields).
  const typedCount = audience.typedNumbers?.length ?? 0;
  const storesLabel = audience.contactIds
    ? t('scheduleSend.audienceSelected', { count: audience.contactIds.length })
    : t('scheduleSend.audienceAll');
  const typedLabel = t('scheduleSend.audienceTyped', { count: typedCount });
  // Typed numbers (2026-12-10) with no store ticked are the whole audience.
  const audienceLabel =
    typedCount === 0
      ? storesLabel
      : audience.contactIds?.length === 0
        ? typedLabel
        : t('scheduleSend.audienceStoresAndTyped', { stores: storesLabel, typed: typedLabel });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('scheduleSend.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('scheduleSend.subtitle')}
        </p>
      </div>

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Summary Card */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {loadingReach ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
        </div>
        <CostBreakdown cost={cost} loading={loadingReach} embedded />
      </div>

      {/* Processing overlay */}
      {isProcessing && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <p className="text-sm font-medium text-foreground">{t('scheduleSend.sending')}</p>
            </div>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-1.5 w-full animate-pulse rounded-full bg-primary/60" />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex items-center gap-2">
          {onSaveDraft && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
          <DialogTrigger
            render={
              <Button
                disabled={!name.trim() || isProcessing}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              />
            }
          >
            <Send className="h-4 w-4" />
            {t('scheduleSend.sendNow')}
          </DialogTrigger>
          <DialogContent className="border-border bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">{t('scheduleSend.confirmTitle')}</DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {t.rich('scheduleSend.confirmDesc', {
                  count: estimatedReach,
                  template: template.name,
                  b: (chunks) => (
                    <span className="font-medium text-popover-foreground">{chunks}</span>
                  ),
                })}
                {typedCount > 0 && (
                  <span className="mt-2 block">
                    {t('scheduleSend.confirmSplit', { stores: estimatedReach - typedReach, typed: typedReach })}
                  </span>
                )}
                {cost && cost.lines.length > 0 && (
                  <span className="mt-2 block">{tCost('confirmLine', { total: formatInr(cost.totalInr) })}</span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setShowConfirm(false)}
                className="border-border text-muted-foreground"
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={() => {
                  setShowConfirm(false);
                  onSend();
                }}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                <Send className="h-4 w-4" />
                {t('scheduleSend.sendNow')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        </div>
      </div>
    </div>
  );
}
