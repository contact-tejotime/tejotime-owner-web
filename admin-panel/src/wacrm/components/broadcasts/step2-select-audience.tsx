'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  listAudienceStores,
  previewAudience,
  splitTypedNumbers,
  type AudienceConfig,
  type AudiencePreview,
  type AudienceStore,
  type TypedStatus,
} from '@wacrm/lib/broadcast-audience';
import { Button } from '@wacrm/components/ui/button';
import { Checkbox } from '@wacrm/components/ui/checkbox';
import { Input } from '@wacrm/components/ui/input';
import { Textarea } from '@wacrm/components/ui/textarea';
import { Users, Loader2, ArrowRight, ArrowLeft, Search, Phone } from 'lucide-react';
import { useTranslations } from 'next-intl';

// WACRM: contacts are stores, so the CRM's "Upload CSV" audience is gone. So are its audience types
// (Filter by Tags, Custom Field) and Exclude Tags (client, 2026-12-03: WACRM has no tags or custom
// fields): the audience is every store, ticked or unticked one by one. The estimate comes from the
// server, after WhatsApp Messaging's exclusions (opted out, not on WhatsApp, ...), and says why the
// rest are left out.
const EXCLUSION_ORDER = ['opted_out', 'invalid', 'other_country', 'duplicate', 'demo'] as const;

// Typed numbers (client, 2026-12-10): numbers that are not stores, e.g. for a first-time ad. The
// server normalises and judges each one; this box only splits the text. The same cap as the server.
const MAX_TYPED = 1000;
const TYPED_DEBOUNCE_MS = 400;
const TYPED_NOTE_ORDER = ['store', 'opted_out', 'invalid', 'other_country', 'duplicate'] as const satisfies readonly TypedStatus[];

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
  // The box's text, as typed; the audience gets its numbers once typing pauses.
  const [typedText, setTypedText] = useState(() => (audience.typedNumbers ?? []).join(', '));
  const typedList = useMemo(() => splitTypedNumbers(typedText), [typedText]);
  const typedSynced =
    (typedList.length ? typedList : undefined)?.join('\n') === audience.typedNumbers?.join('\n');

  useEffect(() => {
    if (typedSynced) return;
    const timer = setTimeout(() => {
      onUpdate({ ...audience, typedNumbers: typedList.length ? typedList : undefined });
    }, TYPED_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typedSynced, typedList, audience, onUpdate]);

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
      preview = await previewAudience({
        type: 'all',
        contactIds: audience.contactIds,
        ...(audience.typedNumbers ? { typedNumbers: audience.typedNumbers.slice(0, MAX_TYPED) } : {}),
      });
    } catch {
      preview = null;
    }
    if (seq !== estimateSeq.current) return;
    setEstimate(preview);
    setLoadingCount(false);
  }, [audience.contactIds, audience.typedNumbers]);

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

  /**
   * Every store ticked is sent as no list at all, so "every store" still means all. The rest of
   * the audience (the typed numbers) is kept.
   */
  function setSelection(next: Set<string>) {
    const picked = selectableIds.filter((id) => next.has(id));
    onUpdate({
      ...audience,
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

  // What the server made of the typed numbers (only once the box and the estimate agree).
  const typedVerdicts = typedSynced && !loadingCount ? (estimate?.typed ?? null) : null;
  const typedCounts = useMemo(() => {
    const counts: Partial<Record<TypedStatus, number>> = {};
    for (const v of typedVerdicts ?? []) counts[v.status] = (counts[v.status] ?? 0) + 1;
    return counts;
  }, [typedVerdicts]);
  const typedReach = (typedCounts.ok ?? 0) + (typedCounts.store ?? 0);
  const typedNotSent = (typedVerdicts ?? [])
    .filter((v) => v.status === 'invalid' || v.status === 'other_country')
    .map((v) => v.input);
  const typedStoreNames = [...new Set((typedVerdicts ?? []).filter((v) => v.status === 'store').map((v) => v.storeName ?? ''))];
  const tooManyTyped = typedList.length > MAX_TYPED;

  const hasStores =
    audience.contactIds === undefined ||
    (stores ? selectedCount > 0 : audience.contactIds.length > 0);
  const isValid = !tooManyTyped && typedSynced && (hasStores || typedReach > 0);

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
            {selectedCount === 0 && selectableIds.length > 0 && typedList.length === 0 && (
              <p className="mt-2 text-xs text-amber-500">{t('selectAudience.pickAtLeastOne')}</p>
            )}
          </>
        )}
      </div>

      {/* Typed numbers: a separate box, so a first-time ad can go to numbers that are not stores. */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-1 flex items-center gap-2">
          <Phone className="h-4 w-4 text-primary" />
          <p className="text-sm font-medium text-foreground">{t('selectAudience.typed.title')}</p>
          {typedList.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {t('selectAudience.typed.entered', { count: typedList.length })}
            </span>
          )}
        </div>
        <p className="mb-3 text-xs text-muted-foreground">{t('selectAudience.typed.subtitle')}</p>
        <Textarea
          value={typedText}
          onChange={(e) => setTypedText(e.target.value)}
          placeholder={t('selectAudience.typed.placeholder')}
          rows={3}
          className="max-h-48 font-mono text-sm"
          aria-invalid={tooManyTyped || undefined}
        />
        {tooManyTyped ? (
          <p className="mt-2 text-xs text-red-600">{t('selectAudience.typed.tooMany')}</p>
        ) : typedList.length > 0 && (!typedSynced || loadingCount) ? (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin text-primary" />
            {t('selectAudience.typed.checking')}
          </p>
        ) : typedVerdicts && typedVerdicts.length > 0 ? (
          <div className="mt-2 space-y-1 text-xs">
            <p className="text-foreground">
              {[
                t('selectAudience.typed.willGet', { count: typedReach }),
                ...TYPED_NOTE_ORDER.filter((s) => (typedCounts[s] ?? 0) > 0).map((s) =>
                  t(`selectAudience.typed.statuses.${s}`, { count: typedCounts[s] ?? 0 }),
                ),
              ].join(' · ')}
            </p>
            {typedNotSent.length > 0 && (
              <p className="break-words text-red-600">
                {t('selectAudience.typed.listInvalid', {
                  list: typedNotSent.slice(0, 10).join(', ') + (typedNotSent.length > 10 ? ', …' : ''),
                })}
              </p>
            )}
            {typedStoreNames.length > 0 && (
              <p className="break-words text-muted-foreground">
                {t('selectAudience.typed.storeNames', {
                  list: typedStoreNames.slice(0, 10).join(', ') + (typedStoreNames.length > 10 ? ', …' : ''),
                })}
              </p>
            )}
          </div>
        ) : null}
        {/* Every store starts ticked: typing numbers must not quietly send to all of them too. */}
        {typedList.length > 0 && audience.contactIds === undefined && selectableIds.length > 0 && (
          <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600">
            {t('selectAudience.typed.allStoresTicked', { count: selectableIds.length })}
          </p>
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
