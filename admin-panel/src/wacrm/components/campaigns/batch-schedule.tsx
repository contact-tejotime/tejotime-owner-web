'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarClock, ChevronDown, ChevronRight, Hand, Info, Loader2, Repeat, X } from 'lucide-react';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wacrm/components/ui/select';
import { timeZoneChoices } from '@wacrm/lib/campaigns';
import {
  addDays,
  firstBatchDate,
  isCalendarDate,
  isTime,
  rescheduleFrom,
  type ScheduleEntry,
  type ScheduleNote,
} from '@wacrm/lib/campaign-schedule';
import type { CampaignAudienceStore } from '@wacrm/types';

/** Rows shown before "Show all N batches" (a batch size of 1 makes one row per store). */
const BATCHES_SHOWN = 50;
/** Stores shown under a batch before "Show all N". */
const STORES_SHOWN = 100;

/** "Fri, 11 Dec 2026" for a local calendar date, without moving it through any time zone. */
export function dateLabel(date: string): string {
  if (!isCalendarDate(date)) return date;
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** A note's words. `created`: the wizard (a passed time goes when the campaign is created). */
export function useNoteText() {
  const t = useTranslations('Campaigns.schedule.notes');
  return (note: ScheduleNote, created: boolean) => {
    if (note.kind === 'passed') return t(note.first ? (created ? 'passed_create' : 'passed_now') : 'passed_after');
    return t(note.kind, { batch: note.batch });
  };
}

/** The time-zone picker for batch times: the browser's own first, then the usual ones. */
export function TimeZoneSelect({ value, onChange, disabled }: { value: string; onChange: (tz: string) => void; disabled?: boolean }) {
  const zones = useMemo(() => {
    const list = timeZoneChoices();
    return list.includes(value) ? list : [value, ...list];
  }, [value]);
  const items = useMemo(() => Object.fromEntries(zones.map((z) => [z, z])), [zones]);
  return (
    <Select value={value} items={items} disabled={disabled} onValueChange={(v) => v && onChange(String(v))}>
      <SelectTrigger className="h-8 w-full border-border bg-muted text-xs text-foreground">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {zones.map((z) => (
          <SelectItem key={z} value={z}>
            {z}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface BatchScheduleProps {
  /** Each batch's size, in order. */
  sizes: number[];
  /** Each batch's entry, the same length; null = by hand. */
  schedule: ScheduleEntry[];
  onChange: (schedule: ScheduleEntry[]) => void;
  timezone: string;
  onTimezoneChange: (tz: string) => void;
  /** Each batch's stores; null while they load. */
  storesByBatch: CampaignAudienceStore[][] | null;
  storesError: string | null;
  notes: (ScheduleNote | null)[];
}

/**
 * The wizard's batch list (client, 2026-12-11): every batch with its size, its date and time (by
 * default 10:00, Batch 1 today or tomorrow, a day apart), "Send by hand", "Reschedule the rest",
 * a note when it can't go at its time, and the stores in it.
 */
export function BatchSchedule({
  sizes,
  schedule,
  onChange,
  timezone,
  onTimezoneChange,
  storesByBatch,
  storesError,
  notes,
}: BatchScheduleProps) {
  const t = useTranslations('Campaigns.schedule');
  const tBatches = useTranslations('Campaigns.batches');
  const noteText = useNoteText();
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [allStores, setAllStores] = useState<Set<number>>(new Set());
  const [allBatches, setAllBatches] = useState(false);

  const setEntry = (i: number, entry: ScheduleEntry) => onChange(schedule.map((e, k) => (k === i ? entry : e)));
  /** "Set a time" on a by-hand batch: the day after the nearest earlier batch with a time, at its time. */
  const suggest = (i: number): ScheduleEntry => {
    for (let k = i - 1; k >= 0; k--) {
      const e = schedule[k];
      if (e && isCalendarDate(e.date) && isTime(e.time)) return { date: addDays(e.date, i - k), time: e.time };
    }
    return { date: firstBatchDate(timezone, new Date()), time: '10:00' };
  };
  const toggle = (set: Set<number>, i: number) => {
    const next = new Set(set);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    return next;
  };
  const shown = allBatches ? sizes.length : Math.min(sizes.length, BATCHES_SHOWN);

  return (
    <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-xl">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <CalendarClock className="h-4 w-4 text-primary" />
            {tBatches('scheduleTitle')}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">{tBatches('scheduleSubtitle')}</p>
        </div>
        <div className="w-56">
          <label className="mb-1 block text-[11px] text-muted-foreground">{t('timezone')}</label>
          <TimeZoneSelect value={timezone} onChange={onTimezoneChange} />
        </div>
      </div>

      {storesError && <p className="text-xs text-red-600">{t('storesFailed', { error: storesError })}</p>}

      <ul className="divide-y divide-border rounded-lg border border-border">
        {sizes.slice(0, shown).map((size, i) => {
          const entry = schedule[i] ?? null;
          const note = notes[i];
          const stores = storesByBatch?.[i] ?? null;
          const isOpen = open.has(i);
          const bad = entry !== null && (!isCalendarDate(entry.date) || !isTime(entry.time));
          return (
            <li key={i} className="px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="w-28 shrink-0">
                  <p className="text-sm font-medium text-foreground">{t('batchNo', { n: i + 1 })}</p>
                  <p className="text-xs text-muted-foreground">{t('stores', { count: size })}</p>
                </div>
                {entry ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      type="date"
                      aria-label={`${t('batchNo', { n: i + 1 })} ${t('date')}`}
                      value={entry.date}
                      onChange={(e) => setEntry(i, { ...entry, date: e.target.value })}
                      className="h-8 w-40 border-border bg-muted text-foreground"
                      aria-invalid={bad || undefined}
                    />
                    <Input
                      type="time"
                      aria-label={`${t('batchNo', { n: i + 1 })} ${t('time')}`}
                      value={entry.time}
                      onChange={(e) => setEntry(i, { ...entry, time: e.target.value })}
                      className="h-8 w-28 border-border bg-muted text-foreground"
                      aria-invalid={bad || undefined}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setEntry(i, null)}
                      className="h-8 px-2 text-xs text-muted-foreground"
                      title={t('clear')}
                    >
                      <X className="h-3.5 w-3.5" />
                      {t('clear')}
                    </Button>
                    {i < sizes.length - 1 && !bad && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onChange(rescheduleFrom(schedule, i))}
                        className="h-8 px-2 text-xs text-muted-foreground"
                        title={t('rescheduleRestHint', { time: entry.time })}
                      >
                        <Repeat className="h-3.5 w-3.5" />
                        {t('rescheduleRest')}
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs text-foreground">
                      <Hand className="h-3.5 w-3.5 text-muted-foreground" />
                      {t('byHand')}
                      <span className="text-muted-foreground">· {t('byHandHint')}</span>
                    </span>
                    <Button size="sm" variant="outline" onClick={() => setEntry(i, suggest(i))} className="h-8 border-border text-xs text-muted-foreground">
                      <CalendarClock className="h-3.5 w-3.5" />
                      {t('setTime')}
                    </Button>
                  </div>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setOpen((s) => toggle(s, i))}
                  className="ml-auto h-8 px-2 text-xs text-muted-foreground"
                  aria-expanded={isOpen}
                >
                  {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {isOpen ? t('hideStores') : t('showStores')}
                </Button>
              </div>
              {note && (
                <p className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-700">
                  <Info className="h-3.5 w-3.5 shrink-0" />
                  {noteText(note, true)}
                </p>
              )}
              {isOpen && (
                <div className="mt-2 rounded-md bg-muted/50 px-3 py-2">
                  {stores === null ? (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {t('loadingStores')}
                    </p>
                  ) : (
                    <>
                      <ol className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2" start={1}>
                        {(allStores.has(i) ? stores : stores.slice(0, STORES_SHOWN)).map((s) => (
                          <li key={s.id} className="flex min-w-0 items-baseline gap-2">
                            <span className="truncate text-foreground">{s.name || t('unnamed')}</span>
                            <span className="shrink-0 tabular-nums text-muted-foreground">{s.phone ?? ''}</span>
                            {s.city && <span className="truncate text-muted-foreground">{s.city}</span>}
                          </li>
                        ))}
                      </ol>
                      {!allStores.has(i) && stores.length > STORES_SHOWN && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setAllStores((s) => toggle(s, i))}
                          className="mt-1 h-7 px-2 text-xs text-primary"
                        >
                          {t('showAll', { count: stores.length })}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {shown < sizes.length && (
        <Button size="sm" variant="outline" onClick={() => setAllBatches(true)} className="border-border text-xs text-muted-foreground">
          {t('moreBatches', { count: sizes.length })}
        </Button>
      )}
    </div>
  );
}
