'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowLeft, CalendarClock, Info, Layers, Loader2, Rocket } from 'lucide-react';
import { wacrmFetch } from '@wacrm/data/client';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import { CostBreakdown } from '@wacrm/components/broadcasts/cost-breakdown';
import { extractTemplateVariables } from '@wacrm/lib/whatsapp/template-validators';
import { batchSizesLabel, splitBatches } from '@wacrm/lib/campaign-batches';
import { previewCampaignAudience, type CampaignVariables } from '@wacrm/lib/campaigns';
import { fitSchedule, localNow, scheduleNotes, scheduleValid, type ScheduleEntry } from '@wacrm/lib/campaign-schedule';
import { frontendUrl } from '@/lib/frontend-url';
import type { CampaignAudiencePreview, CampaignAudienceStore, Contact, MessageTemplate } from '@wacrm/types';
import { BatchSchedule, dateLabel } from './batch-schedule';

/** The server's bounds (campaigns.routes.ts: batchSize 1..5000). */
const MAX_BATCH = 5000;

export interface BatchSettings {
  name: string;
  batchSize: string;
  /** The zone batch times are written in. */
  timezone: string;
}

interface StepBatchesProps {
  template: MessageTemplate;
  variables: CampaignVariables;
  /** The Contacts step's count, cost and daily cap. */
  preview: CampaignAudiencePreview | null;
  /** The first ticked store: the review's preview is filled with its details. */
  firstStoreId: string | null;
  /** The selection, asked again for its batch order (which store is in which batch). */
  audience: { contactIds?: string[]; templateId: string; skipAlreadyReceived: boolean };
  /** The Contacts step's stores, for their names and numbers. */
  stores: CampaignAudienceStore[] | null;
  settings: BatchSettings;
  onChange: (settings: BatchSettings) => void;
  /** The owner's edits to the batch times; empty = the defaults. */
  schedule: ScheduleEntry[];
  onScheduleChange: (schedule: ScheduleEntry[]) => void;
  /** When the step opened: the defaults are made from this moment, so they stay what was shown. */
  defaultsAt: Date;
  onCreate: () => void;
  onBack: () => void;
  creating: boolean;
}

/** The batch size as the server takes it, or null. */
export function parseBatchSize(value: string): number | null {
  const n = Number(value.trim());
  return Number.isInteger(n) && n >= 1 && n <= MAX_BATCH ? n : null;
}

/**
 * The template's text as this store will get it. The same values the server sends
 * (backend lib/wacrm-broadcast.ts resolveVariables), as Broadcasts' Personalize step previews them.
 */
function fillTemplate(template: MessageTemplate, variables: CampaignVariables, contact: Contact | null): string {
  const store = contact?.store;
  let text = template.body_text;
  for (const key of extractTemplateVariables(template.body_text)) {
    const placeholder = `{{${key}}}`;
    const m = variables[key];
    let value = placeholder;
    if (m?.type === 'static' && m.value) value = m.value;
    else if (m?.type === 'field' && m.value && contact) {
      const fields: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email?.trim() || contact.company,
        company: contact.company,
        city: store?.city?.trim() || 'your city',
        area: store?.area?.trim() || store?.city?.trim() || 'your area',
        category: store?.category?.trim() || 'business',
        page_url: `${frontendUrl()}/${store?.phone ?? ''}?src=${encodeURIComponent(`wa_${template.name}`)}`,
        review_url: store?.google_review_url?.trim() || `${frontendUrl()}/${store?.phone ?? ''}/r`,
      };
      value = fields[m.value] || placeholder;
    }
    text = text.replaceAll(placeholder, value);
  }
  return text;
}

/**
 * The wizard's last step: the name, the batch size with its live split ("1,100 contacts → 6
 * batches: 200, 200, 200, 200, 200, 100"), every batch with its date and time and its stores
 * (client, 2026-12-11), and the review (the message as the first store gets it, the totals, the
 * first and last batch and the estimated cost).
 */
export function StepBatches({
  template,
  variables,
  preview,
  firstStoreId,
  audience,
  stores,
  settings,
  onChange,
  schedule,
  onScheduleChange,
  defaultsAt,
  onCreate,
  onBack,
  creating,
}: StepBatchesProps) {
  const t = useTranslations('Campaigns.batches');
  const tSchedule = useTranslations('Campaigns.schedule');
  const tWizard = useTranslations('Broadcasts.wizard');

  const [contact, setContact] = useState<{ id: string; contact: Contact | null } | null>(null);
  useEffect(() => {
    if (!firstStoreId) return;
    let live = true;
    wacrmFetch<{ contact: Contact }>(`/contacts/${firstStoreId}`).then(({ data }) => {
      if (live) setContact({ id: firstStoreId, contact: data?.contact ?? null });
    });
    return () => {
      live = false;
    };
  }, [firstStoreId]);
  const previewContact = contact && contact.id === firstStoreId ? contact.contact : null;
  const loadingContact = !!firstStoreId && (!contact || contact.id !== firstStoreId);

  // The stores in batch order, as "Create campaign" will split them (the server's order, not the
  // tick list's alphabetical one). Asked once: the selection can't change on this step.
  const [order, setOrder] = useState<{ ids: string[] | null; error: string | null }>({ ids: null, error: null });
  const { contactIds, templateId, skipAlreadyReceived } = audience;
  useEffect(() => {
    let live = true;
    previewCampaignAudience({ contactIds, templateId, skipAlreadyReceived, withOrder: true }).then(({ data, error }) => {
      if (live) setOrder({ ids: data?.order ?? (error ? null : []), error: error?.message ?? null });
    });
    return () => {
      live = false;
    };
  }, [contactIds, templateId, skipAlreadyReceived]);

  const count = preview?.count ?? 0;
  const cap = preview?.daily_cap ?? 250;
  const size = parseBatchSize(settings.batchSize);
  const batches = useMemo(() => (size ? splitBatches(count, size) : []), [count, size]);
  const fitted = useMemo(
    () => fitSchedule(schedule, batches.length, settings.timezone, defaultsAt),
    [schedule, batches.length, settings.timezone, defaultsAt],
  );
  const notes = scheduleNotes(
    fitted.map((entry) => ({ entry, gone: false })),
    localNow(settings.timezone, new Date()),
  );
  const storesByBatch = useMemo(() => {
    if (!order.ids || !size) return null;
    const byId = new Map((stores ?? []).map((s) => [s.id, s]));
    return batches.map((_, i) =>
      order.ids!.slice(i * size, (i + 1) * size).map(
        (id) => byId.get(id) ?? { id, name: '', phone: null, city: null, area: null, exclusion: null },
      ),
    );
  }, [order.ids, stores, batches, size]);
  const first = fitted[0] ?? null;
  const last = fitted.length ? fitted[fitted.length - 1] : null;
  // Any batch whose time has passed goes when the campaign is created: batches don't wait for each other.
  const anyPassed = notes.some((n) => n?.kind === 'passed');

  const set = (patch: Partial<BatchSettings>) => onChange({ ...settings, ...patch });
  const timesValid = scheduleValid(fitted);
  const valid = !!settings.name.trim() && size !== null && count > 0 && timesValid;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('name')}</label>
        <Input
          value={settings.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder={t('namePlaceholder')}
          maxLength={200}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-2">
        <label className="block text-sm font-medium text-foreground" htmlFor="campaign-batch-size">
          {t('batchSize')}
        </label>
        <Input
          id="campaign-batch-size"
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_BATCH}
          value={settings.batchSize}
          onChange={(e) => set({ batchSize: e.target.value })}
          className="w-40 border-border bg-muted text-foreground"
          aria-invalid={size === null || undefined}
        />
        <p className="text-xs text-muted-foreground">{t('batchSizeHint', { cap })}</p>
        {size === null ? (
          <p className="text-xs text-red-600">{t('batchSizeInvalid')}</p>
        ) : (
          <p className="flex items-center gap-1.5 text-sm text-foreground">
            <Layers className="h-4 w-4 shrink-0 text-primary" />
            {t('split', { count, batches: batches.length, sizes: batchSizesLabel(batches) })}
          </p>
        )}
      </div>

      {size !== null && batches.length > 0 && (
        <BatchSchedule
          sizes={batches}
          schedule={fitted}
          onChange={onScheduleChange}
          timezone={settings.timezone}
          onTimezoneChange={(timezone) => set({ timezone })}
          storesByBatch={storesByBatch}
          storesError={order.error}
          notes={notes}
        />
      )}
      {!timesValid && <p className="text-xs text-red-600">{t('scheduleInvalid')}</p>}

      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-4">
        <p className="text-sm font-medium text-foreground">{t('review')}</p>
        <div>
          <p className="mb-1.5 text-xs text-muted-foreground">
            {t('preview')}{' '}
            {loadingContact ? (
              <Loader2 className="inline h-3 w-3 animate-spin text-primary" />
            ) : previewContact ? (
              t('previewWith', { store: previewContact.company || previewContact.name || '' })
            ) : (
              t('previewSample')
            )}
          </p>
          <div className="max-w-md rounded-lg rounded-tl-none bg-primary/10 px-3 py-2">
            <p className="whitespace-pre-wrap break-words text-sm text-foreground">{fillTemplate(template, variables, previewContact)}</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
          <div>
            <p className="text-xs text-muted-foreground">{tWizard('scheduleSend.template')}</p>
            <p className="truncate text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('total')}</p>
            <p className="font-medium text-foreground">{count.toLocaleString()}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('batchCount')}</p>
            <p className="font-medium text-foreground">{batches.length.toLocaleString()}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('firstBatch')}</p>
            <p className="flex items-center gap-1 font-medium text-foreground">
              <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
              {first ? `${dateLabel(first.date)} ${first.time}` : t('byHandValue')}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('lastBatch')}</p>
            <p className="font-medium text-foreground">{last ? `${dateLabel(last.date)} ${last.time}` : t('byHandValue')}</p>
          </div>
        </div>
        {batches.some((b) => b > cap) && <p className="text-xs text-muted-foreground">{t('capHint', { cap })}</p>}
        <CostBreakdown cost={preview?.cost ?? null} loading={false} embedded />
        {anyPassed ? (
          <p className="flex items-center gap-1.5 text-xs text-amber-700">
            <Info className="h-3.5 w-3.5 shrink-0" />
            {tSchedule('notes.passed_create')}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('nothingSentYet')}</p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button variant="outline" onClick={onBack} disabled={creating} className="border-border text-muted-foreground">
          <ArrowLeft className="h-4 w-4" />
          {tWizard('back')}
        </Button>
        <Button
          onClick={onCreate}
          disabled={!valid || creating}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Rocket className="h-4 w-4" />}
          {creating ? t('creating') : t('create')}
        </Button>
      </div>
    </div>
  );
}
