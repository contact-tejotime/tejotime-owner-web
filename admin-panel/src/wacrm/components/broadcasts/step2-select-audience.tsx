'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  listAudienceStores,
  previewAudience,
  type AudienceConfig,
  type AudiencePreview,
  type AudienceStore,
} from '@wacrm/lib/broadcast-audience';
import { Button } from '@wacrm/components/ui/button';
import { Checkbox } from '@wacrm/components/ui/checkbox';
import { Input } from '@wacrm/components/ui/input';
import { Users, Loader2, ArrowRight, ArrowLeft, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';

// WACRM: contacts are stores, so the CRM's "Upload CSV" audience is gone. So are its audience types
// (Filter by Tags, Custom Field) and Exclude Tags (client, 2026-12-03: WACRM has no tags or custom
// fields): the audience is every store, ticked or unticked one by one. The estimate comes from the
// server, after WhatsApp Messaging's exclusions (opted out, not on WhatsApp, ...), and says why the
// rest are left out.
const EXCLUSION_ORDER = ['opted_out', 'invalid', 'other_country', 'duplicate', 'demo'] as const;

interface Step2Props {
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2SelectAudience({
  audience,
  onUpdate,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');

  const [estimate, setEstimate] = useState<AudiencePreview | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  // Every store with a tick box (client, 2026-12-03): untick the stores that should not get this
  // broadcast. Loaded once, apart from the estimate, which re-counts on every tick.
  const [storeList, setStoreList] = useState<{
    stores: AudienceStore[] | null;
    error: boolean;
  } | null>(null);
  const [storeSearch, setStoreSearch] = useState('');

  useEffect(() => {
    let live = true;
    listAudienceStores({ type: 'all' })
      .then((list) => {
        if (live) setStoreList({ stores: list, error: false });
      })
      .catch(() => {
        if (live) setStoreList({ stores: null, error: true });
      });
    return () => {
      live = false;
    };
  }, []);
  const stores = storeList?.stores ?? null;
  const loadingStores = storeList === null;
  const storesError = storeList?.error === true;

  const estimateSeq = useRef(0);
  const fetchEstimatedCount = useCallback(async () => {
    const seq = ++estimateSeq.current;
    setLoadingCount(true);
    let preview: AudiencePreview | null;
    try {
      preview = await previewAudience({ type: 'all', contactIds: audience.contactIds });
    } catch {
      preview = null;
    }
    if (seq !== estimateSeq.current) return;
    setEstimate(preview);
    setLoadingCount(false);
  }, [audience.contactIds]);

  useEffect(() => {
    fetchEstimatedCount();
  }, [fetchEstimatedCount]);

  // Only stores that can be messaged can be ticked; the rest are listed with their reason.
  const selectableIds = useMemo(
    () => (stores ?? []).filter((s) => !s.exclusion).map((s) => s.id),
    [stores],
  );
  // No contactIds = every store is ticked.
  const selectedIds = useMemo(
    () => new Set(audience.contactIds ?? selectableIds),
    [audience.contactIds, selectableIds],
  );
  const selectedCount = selectableIds.filter((id) => selectedIds.has(id)).length;

  const searchTerm = storeSearch.trim().toLowerCase();
  const visibleStores = useMemo(() => {
    const list = stores ?? [];
    if (!searchTerm) return list;
    const digits = searchTerm.replace(/\D/g, '');
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(searchTerm) ||
        (s.city ?? '').toLowerCase().includes(searchTerm) ||
        (s.area ?? '').toLowerCase().includes(searchTerm) ||
        (digits.length > 0 && (s.phone ?? '').replace(/\D/g, '').includes(digits)),
    );
  }, [stores, searchTerm]);

  /** Every store ticked is sent as no list at all, so "every store" still means all. */
  function setSelection(next: Set<string>) {
    const picked = selectableIds.filter((id) => next.has(id));
    onUpdate({
      type: 'all',
      contactIds: picked.length === selectableIds.length ? undefined : picked,
    });
  }

  function toggleStore(id: string, checked: boolean) {
    const next = new Set(selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    setSelection(next);
  }

  /** Select all / Deselect all act on the stores shown: all of them, or those the search matches. */
  function setShown(checked: boolean) {
    const next = new Set(selectedIds);
    for (const s of visibleStores) {
      if (s.exclusion) continue;
      if (checked) next.add(s.id);
      else next.delete(s.id);
    }
    setSelection(next);
  }

  const isValid =
    audience.contactIds === undefined ||
    (stores ? selectedCount > 0 : audience.contactIds.length > 0);

  const excludedParts = estimate
    ? EXCLUSION_ORDER.filter((reason) => (estimate.excluded[reason] ?? 0) > 0).map((reason) =>
        t(`selectAudience.excludedReasons.${reason}`, { count: estimate.excluded[reason] ?? 0 }),
      )
    : [];

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium text-foreground">{t('selectAudience.stores')}</p>
            {stores && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('selectAudience.storesSelected', {
                  selected: selectedCount,
                  total: selectableIds.length,
                })}
              </p>
            )}
          </div>
          {stores && stores.length > 0 && (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setShown(true)}
                className="border-border text-muted-foreground"
              >
                {searchTerm ? t('selectAudience.selectMatching') : t('selectAudience.selectAll')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setShown(false)}
                className="border-border text-muted-foreground"
              >
                {searchTerm ? t('selectAudience.deselectMatching') : t('selectAudience.deselectAll')}
              </Button>
            </div>
          )}
        </div>

        {loadingStores ? (
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        ) : storesError ? (
          <p className="text-xs text-red-600">{t('selectAudience.errorLoadStores')}</p>
        ) : !stores || stores.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('selectAudience.noStores')}</p>
        ) : (
          <>
            <div className="relative mb-2">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={storeSearch}
                onChange={(e) => setStoreSearch(e.target.value)}
                placeholder={t('selectAudience.searchStores')}
                className="pl-8"
              />
            </div>
            {visibleStores.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">
                {t('selectAudience.noStoresMatch', { query: storeSearch.trim() })}
              </p>
            ) : (
              <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {visibleStores.map((store) => {
                  const blocked = store.exclusion !== null;
                  const place = [store.area, store.city].filter(Boolean).join(', ');
                  return (
                    <label
                      key={store.id}
                      className={`flex items-center gap-3 px-3 py-2 ${
                        blocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/50'
                      }`}
                    >
                      <Checkbox
                        checked={!blocked && selectedIds.has(store.id)}
                        disabled={blocked}
                        onCheckedChange={(checked) => toggleStore(store.id, checked === true)}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-foreground">{store.name}</p>
                        {(store.phone || place) && (
                          <p className="truncate text-xs text-muted-foreground">
                            {[store.phone, place].filter(Boolean).join(' · ')}
                          </p>
                        )}
                      </div>
                      {store.exclusion && (
                        <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                          {t(`selectAudience.storeReasons.${store.exclusion}`)}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
            {selectedCount === 0 && selectableIds.length > 0 && (
              <p className="mt-2 text-xs text-amber-500">{t('selectAudience.pickAtLeastOne')}</p>
            )}
          </>
        )}
      </div>

      {/* Audience Summary */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <p className="mb-2 text-sm font-medium text-foreground">{t('selectAudience.audienceSummary')}</p>
        {loadingCount ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">{t('selectAudience.calculating')}</span>
          </div>
        ) : estimate !== null ? (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-primary" />
              <span className="text-sm text-foreground">
                {estimate.count.toLocaleString()}
              </span>
              <span className="text-xs text-muted-foreground">{t('selectAudience.estimatedRecipients')}</span>
            </div>
            {excludedParts.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('selectAudience.excludedSummary', { list: excludedParts.join(', ') })}
              </p>
            )}
            {estimate.truncated && (
              <p className="text-xs text-amber-500">{t('selectAudience.tooLarge')}</p>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('selectAudience.estimateFailed')}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={!isValid}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
