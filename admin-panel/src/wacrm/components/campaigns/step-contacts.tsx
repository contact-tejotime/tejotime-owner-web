'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowLeft, ArrowRight, Loader2, Search, Users } from 'lucide-react';
import { Button } from '@wacrm/components/ui/button';
import { Checkbox } from '@wacrm/components/ui/checkbox';
import { Input } from '@wacrm/components/ui/input';
import { Switch } from '@wacrm/components/ui/switch';
import { previewCampaignAudience } from '@wacrm/lib/campaigns';
import type { CampaignAudiencePreview, CampaignAudienceStore, CampaignExclusion } from '@wacrm/types';

/**
 * The wizard's Contacts step, modelled on Broadcasts' audience step (step2-select-audience.tsx):
 * every store with a tick box, a search, and Select / Deselect all (or matching). No tags or
 * filters (client, 2026-12-03), and no typed numbers: a campaign goes to stores only (2026-12-11).
 *
 * The server judges every store as of now (opted out, invalid, other country, duplicate number,
 * demo, and, with the switch on, already got THIS template) and counts the ticked ones: "1,100
 * selected · 18 removed (10 opted out, 5 invalid, 3 duplicates)".
 */

const EXCLUSION_ORDER: readonly CampaignExclusion[] = [
  'opted_out',
  'invalid',
  'other_country',
  'duplicate',
  'demo',
  'already_received',
];
const COUNT_DEBOUNCE_MS = 300;

interface StepContactsProps {
  templateId: string;
  /** The ticked stores; undefined = every store that can be messaged. */
  contactIds: string[] | undefined;
  onContactIdsChange: (ids: string[] | undefined) => void;
  skipAlreadyReceived: boolean;
  onSkipAlreadyReceivedChange: (skip: boolean) => void;
  /** The count and its cost, for the Batches step. */
  onPreview: (preview: CampaignAudiencePreview | null) => void;
  /** The stores as judged, for the Batches step's template preview. */
  onStores: (stores: CampaignAudienceStore[] | null) => void;
  onNext: () => void;
  onBack: () => void;
}

export function StepContacts({
  templateId,
  contactIds,
  onContactIdsChange,
  skipAlreadyReceived,
  onSkipAlreadyReceivedChange,
  onPreview,
  onStores,
  onNext,
  onBack,
}: StepContactsProps) {
  const t = useTranslations('Campaigns.contacts');
  const tEx = useTranslations('Campaigns.exclusions');
  const tReason = useTranslations('Campaigns.storeReasons');
  const tWizard = useTranslations('Broadcasts.wizard');

  // The whole store list, judged with this template and the switch: loaded again when either changes.
  // Keyed by what it was loaded for, so a change shows the spinner without resetting state in the effect.
  const listKey = `${templateId}|${skipAlreadyReceived}`;
  const [loaded, setLoaded] = useState<{ key: string; stores: CampaignAudienceStore[] | null; error: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    previewCampaignAudience({ templateId, skipAlreadyReceived, withStores: true }).then(({ data, error }) => {
      if (!live) return;
      setLoaded(
        error || !data
          ? { key: listKey, stores: null, error: true }
          : { key: listKey, stores: data.stores ?? [], error: false },
      );
    });
    return () => {
      live = false;
    };
  }, [templateId, skipAlreadyReceived, listKey]);
  const list = loaded?.key === listKey ? loaded : null;
  const stores = list?.stores ?? null;
  useEffect(() => onStores(stores), [stores, onStores]);

  // The count for the ticked stores, re-asked (debounced) on every tick.
  const [estimate, setEstimate] = useState<CampaignAudiencePreview | null>(null);
  const [counting, setCounting] = useState(true);
  const seq = useRef(0);
  const recount = useCallback(async () => {
    const mine = ++seq.current;
    setCounting(true);
    const { data } = await previewCampaignAudience({ contactIds, templateId, skipAlreadyReceived });
    if (mine !== seq.current) return;
    setEstimate(data ?? null);
    onPreview(data ?? null);
    setCounting(false);
  }, [contactIds, templateId, skipAlreadyReceived, onPreview]);
  useEffect(() => {
    const timer = setTimeout(recount, COUNT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [recount]);

  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();

  const selectableIds = useMemo(() => (stores ?? []).filter((s) => !s.exclusion).map((s) => s.id), [stores]);
  const selected = useMemo(() => new Set(contactIds ?? selectableIds), [contactIds, selectableIds]);
  const selectedCount = selectableIds.filter((id) => selected.has(id)).length;

  const visible = useMemo(() => {
    const all = stores ?? [];
    if (!term) return all;
    const digits = term.replace(/\D/g, '');
    return all.filter(
      (s) =>
        s.name.toLowerCase().includes(term) ||
        (s.city ?? '').toLowerCase().includes(term) ||
        (s.area ?? '').toLowerCase().includes(term) ||
        (digits.length > 0 && (s.phone ?? '').replace(/\D/g, '').includes(digits)),
    );
  }, [stores, term]);

  /** Every store ticked is sent as no list, so "every store" stays all of them. */
  function setSelection(next: Set<string>) {
    const picked = selectableIds.filter((id) => next.has(id));
    onContactIdsChange(picked.length === selectableIds.length ? undefined : picked);
  }
  function toggle(id: string, checked: boolean) {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelection(next);
  }
  /** Select / Deselect act on the stores shown: all of them, or those the search matches. */
  function setShown(checked: boolean) {
    const next = new Set(selected);
    for (const s of visible) {
      if (s.exclusion) continue;
      if (checked) next.add(s.id);
      else next.delete(s.id);
    }
    setSelection(next);
  }

  const removed = estimate ? EXCLUSION_ORDER.reduce((n, r) => n + (estimate.excluded[r] ?? 0), 0) : 0;
  const removedList = estimate
    ? EXCLUSION_ORDER.filter((r) => (estimate.excluded[r] ?? 0) > 0)
        .map((r) => tEx(r, { count: estimate.excluded[r] }))
        .join(', ')
    : '';
  const canGoOn = !counting && !!estimate && estimate.count > 0 && !estimate.truncated && (stores === null || selectedCount > 0);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-foreground">{t('stores')}</p>
            {stores && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('storesSelected', { selected: selectedCount, total: selectableIds.length })}
              </p>
            )}
          </div>
          {stores && stores.length > 0 && (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setShown(true)} className="border-border text-muted-foreground">
                {term ? t('selectMatching') : t('selectAll')}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setShown(false)} className="border-border text-muted-foreground">
                {term ? t('deselectMatching') : t('deselectAll')}
              </Button>
            </div>
          )}
        </div>

        {list === null ? (
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        ) : list.error ? (
          <p className="text-xs text-red-600">{t('errorLoadStores')}</p>
        ) : !stores || stores.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('noStores')}</p>
        ) : (
          <>
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('searchStores')} className="pl-8" />
            </div>
            {visible.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">{t('noStoresMatch', { query: search.trim() })}</p>
            ) : (
              <div className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {visible.map((store) => {
                  const blocked = store.exclusion !== null;
                  const place = [store.area, store.city].filter(Boolean).join(', ');
                  return (
                    <label
                      key={store.id}
                      className={`flex items-center gap-3 px-3 py-2 ${blocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/50'}`}
                    >
                      <Checkbox
                        checked={!blocked && selected.has(store.id)}
                        disabled={blocked}
                        onCheckedChange={(checked) => toggle(store.id, checked === true)}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-foreground">{store.name}</p>
                        {(store.phone || place) && (
                          <p className="truncate text-xs text-muted-foreground">{[store.phone, place].filter(Boolean).join(' · ')}</p>
                        )}
                      </div>
                      {store.exclusion && (
                        <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                          {tReason(store.exclusion)}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
            {selectedCount === 0 && selectableIds.length > 0 && (
              <p className="mt-2 text-xs text-amber-500">{t('pickAtLeastOne')}</p>
            )}
          </>
        )}
      </div>

      <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-card/50 p-4">
        <Switch checked={skipAlreadyReceived} onCheckedChange={(checked) => onSkipAlreadyReceivedChange(checked === true)} />
        <span>
          <span className="block text-sm font-medium text-foreground">{t('skipReceived')}</span>
          <span className="mt-0.5 block text-xs text-muted-foreground">{t('skipReceivedHint')}</span>
        </span>
      </label>

      <div className="rounded-xl border border-border bg-card/50 p-4">
        {counting ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">{t('calculating')}</span>
          </div>
        ) : estimate ? (
          <div className="space-y-1.5">
            <p className="flex flex-wrap items-center gap-x-1.5 text-sm text-foreground">
              <Users className="h-4 w-4 text-primary" />
              <span className="font-medium">{t('summary', { count: estimate.count })}</span>
              {removed > 0 && <span className="text-muted-foreground">· {t('removed', { count: removed, list: removedList })}</span>}
            </p>
            {estimate.truncated && <p className="text-xs text-amber-500">{t('tooLarge')}</p>}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{t('estimateFailed')}</p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button variant="outline" onClick={onBack} className="border-border text-muted-foreground">
          <ArrowLeft className="h-4 w-4" />
          {tWizard('back')}
        </Button>
        <Button onClick={onNext} disabled={!canGoOn} className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {tWizard('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
