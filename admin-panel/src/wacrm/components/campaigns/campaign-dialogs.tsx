'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, RotateCcw, Send } from 'lucide-react';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@wacrm/components/ui/dialog';
import type { RetryMode } from '@wacrm/lib/campaigns';
import { isCalendarDate, isTime, type BatchSlot, type ScheduleEntry } from '@wacrm/lib/campaign-schedule';

/**
 * Over the daily limit (WHATSAPP_DAILY_CAP: unique numbers sent a template in a rolling 24 hours):
 * "Send only N now" or "Wait". The numbers come from the batch's quota, or from the server's
 * DAILY_LIMIT refusal when the limit filled up between the two.
 */
export function QuotaDialog({
  numbers,
  onClose,
  onSendOnly,
  busy,
}: {
  numbers: { remaining: number; needed: number; cap: number } | null;
  onClose: () => void;
  onSendOnly: (n: number) => void;
  busy: boolean;
}) {
  const t = useTranslations('Campaigns.quota');
  return (
    <Dialog open={numbers !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t('title')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {numbers && numbers.remaining > 0 ? t('body', numbers) : t('usedUp', { cap: numbers?.cap ?? 0 })}
            <span className="mt-2 block">{t('waitHint')}</span>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="border-border text-muted-foreground">
            {t('wait')}
          </Button>
          {numbers && numbers.remaining > 0 && (
            <Button
              onClick={() => onSendOnly(numbers.remaining)}
              disabled={busy}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              {t('sendOnly', { count: numbers.remaining })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const MODES: RetryMode[] = ['now', 'next_batch', 'new_batch'];
const MODE_KEYS: Record<RetryMode, { label: string; hint: string }> = {
  now: { label: 'modeNow', hint: 'modeNowHint' },
  next_batch: { label: 'modeNext', hint: 'modeNextHint' },
  new_batch: { label: 'modeNew', hint: 'modeNewHint' },
};

/** Retry selected / Retry all retryable: now, with the next batch, or as a new retry batch. */
export function RetryDialog({
  target,
  onClose,
  onRetry,
  busy,
}: {
  /** null = closed. */
  target: { all: boolean; count: number } | null;
  onClose: () => void;
  onRetry: (mode: RetryMode) => void;
  busy: boolean;
}) {
  const t = useTranslations('Campaigns.retry');
  const [mode, setMode] = useState<RetryMode>('now');
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {target?.all ? t('titleAll') : t('title', { count: target?.count ?? 0 })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('intro')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2" role="radiogroup">
          {MODES.map((m) => (
            <label
              key={m}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${
                mode === m ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50'
              }`}
            >
              <input
                type="radio"
                name="campaign-retry-mode"
                value={m}
                checked={mode === m}
                onChange={() => setMode(m)}
                className="mt-1 accent-[var(--primary)]"
              />
              <span>
                <span className="block text-sm font-medium text-foreground">{t(MODE_KEYS[m].label)}</span>
                <span className="block text-xs text-muted-foreground">{t(MODE_KEYS[m].hint)}</span>
              </span>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="border-border text-muted-foreground">
            {t('cancel')}
          </Button>
          <Button onClick={() => onRetry(mode)} disabled={busy} className="bg-primary text-primary-foreground hover:bg-primary/90">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
            {t('go')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Edit contact: the store's marketing-only WhatsApp number, as WhatsApp Messaging edits it. */
export function EditNumberDialog({
  store,
  onClose,
  onSave,
  busy,
}: {
  store: { name: string; phone: string } | null;
  onClose: () => void;
  onSave: (phone: string) => void;
  busy: boolean;
}) {
  const t = useTranslations('Campaigns.editNumber');
  return (
    <Dialog open={store !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        {/* Keyed by the store, so the box starts on that store's number each time it opens. */}
        {store && <EditNumberForm key={`${store.name}|${store.phone}`} store={store} onClose={onClose} onSave={onSave} busy={busy} t={t} />}
      </DialogContent>
    </Dialog>
  );
}

function EditNumberForm({
  store,
  onClose,
  onSave,
  busy,
  t,
}: {
  store: { name: string; phone: string };
  onClose: () => void;
  onSave: (phone: string) => void;
  busy: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const [phone, setPhone] = useState(store.phone);
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">{t('title', { name: store.name })}</DialogTitle>
        <DialogDescription className="text-muted-foreground">{t('body')}</DialogDescription>
      </DialogHeader>
      <Input
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        placeholder={t('placeholder')}
        inputMode="tel"
        className="border-border bg-muted text-foreground"
      />
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={busy} className="border-border text-muted-foreground">
          {t('cancel')}
        </Button>
        <Button
          onClick={() => onSave(phone)}
          disabled={busy || !phone.trim()}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('save')}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * The pencil by the campaign's name (client, 2026-12-18). The name is only the panel's label: the
 * stores never see it, and the batches, their times and the stores stay as they are.
 */
export function RenameDialog({
  name,
  onClose,
  onSave,
  busy,
}: {
  /** The current name; null = closed. */
  name: string | null;
  onClose: () => void;
  onSave: (name: string) => void;
  busy: boolean;
}) {
  const t = useTranslations('Campaigns.rename');
  return (
    <Dialog open={name !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        {name !== null && <RenameForm name={name} onClose={onClose} onSave={onSave} busy={busy} t={t} />}
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({
  name,
  onClose,
  onSave,
  busy,
  t,
}: {
  name: string;
  onClose: () => void;
  onSave: (name: string) => void;
  busy: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const [value, setValue] = useState(name);
  const next = value.trim();
  const canSave = !busy && next !== '' && next !== name;
  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) onSave(next);
      }}
    >
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">{t('title')}</DialogTitle>
        <DialogDescription className="text-muted-foreground">{t('body')}</DialogDescription>
      </DialogHeader>
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label={t('label')}
        maxLength={200}
        autoFocus
        className="border-border bg-muted text-foreground"
      />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy} className="border-border text-muted-foreground">
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={!canSave} className="bg-primary text-primary-foreground hover:bg-primary/90">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * "Change time" on a batch not yet started (client, 2026-12-11): its date and time in the
 * campaign's zone, or by hand. Saving changes only this batch; "Save and reschedule the rest" also
 * sets every later unsent batch a day apart from it, at the same time.
 */
export function EditTimeDialog({
  batch,
  timezone,
  hasLater,
  onClose,
  onSave,
  busy,
}: {
  batch: { batchNo: number; slot: BatchSlot | null; fallback: BatchSlot } | null;
  timezone: string;
  /** There are later unsent batches to reschedule. */
  hasLater: boolean;
  onClose: () => void;
  onSave: (entry: ScheduleEntry, rest: boolean) => void;
  busy: boolean;
}) {
  const t = useTranslations('Campaigns.editTime');
  return (
    <Dialog open={batch !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        {/* Keyed by the batch and its time, so the form starts on them each time it opens. */}
        {batch && (
          <EditTimeForm
            key={`${batch.batchNo}|${batch.slot?.date ?? ''}|${batch.slot?.time ?? ''}`}
            batch={batch}
            timezone={timezone}
            hasLater={hasLater}
            onClose={onClose}
            onSave={onSave}
            busy={busy}
            t={t}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function EditTimeForm({
  batch,
  timezone,
  hasLater,
  onClose,
  onSave,
  busy,
  t,
}: {
  batch: { batchNo: number; slot: BatchSlot | null; fallback: BatchSlot };
  timezone: string;
  hasLater: boolean;
  onClose: () => void;
  onSave: (entry: ScheduleEntry, rest: boolean) => void;
  busy: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const start = batch.slot ?? batch.fallback;
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [byHand, setByHand] = useState(batch.slot === null);
  const valid = byHand || (isCalendarDate(date) && isTime(time));
  const entry: ScheduleEntry = byHand ? null : { date, time };
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">{t('title', { n: batch.batchNo })}</DialogTitle>
        <DialogDescription className="text-muted-foreground">{t('zone', { tz: timezone })}</DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="date"
            value={date}
            disabled={byHand}
            onChange={(e) => setDate(e.target.value)}
            aria-label={t('title', { n: batch.batchNo })}
            className="w-44 border-border bg-muted text-foreground"
          />
          <Input
            type="time"
            value={time}
            disabled={byHand}
            onChange={(e) => setTime(e.target.value)}
            className="w-32 border-border bg-muted text-foreground"
          />
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input type="checkbox" checked={byHand} onChange={(e) => setByHand(e.target.checked)} className="h-4 w-4 accent-primary" />
          {t('byHand')}
        </label>
        {!valid && <p className="text-xs text-red-600">{t('invalid')}</p>}
        {hasLater && !byHand && <p className="text-xs text-muted-foreground">{t('saveRestHint')}</p>}
      </div>
      <DialogFooter className="flex-wrap gap-2">
        <Button variant="outline" onClick={onClose} disabled={busy} className="border-border text-muted-foreground">
          {t('cancel')}
        </Button>
        {hasLater && !byHand && (
          <Button variant="outline" onClick={() => onSave(entry, true)} disabled={busy || !valid} className="border-border text-foreground">
            {t('saveRest')}
          </Button>
        )}
        <Button onClick={() => onSave(entry, false)} disabled={busy || !valid} className="bg-primary text-primary-foreground hover:bg-primary/90">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('save')}
        </Button>
      </DialogFooter>
    </>
  );
}
