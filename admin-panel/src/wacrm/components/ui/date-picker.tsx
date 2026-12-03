"use client";

import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";

import { cn } from "@wacrm/lib/utils";
import { monthGrid, parseDateOnly, toDateOnly } from "@wacrm/lib/date-only";
import { Popover, PopoverContent, PopoverTrigger } from "@wacrm/components/ui/popover";

/**
 * A date field that opens a month calendar (WACRM addition, client 2026-12-03: the deal form's
 * native date box showed "dd-mm-yyyy" with its calendar icon invisible on the dark theme).
 * `value` is a calendar date, "YYYY-MM-DD", or "" for none — the same string the API stores —
 * always read and written with local date parts (lib/date-only), never through UTC.
 */
export function DatePicker({
  value,
  onChange,
  placeholder,
  id,
  disabled,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
}) {
  const t = useTranslations("DatePicker");
  const locale = useLocale();
  const selected = parseDateOnly(value);
  const [open, setOpen] = useState(false);
  // The month on show: the chosen date's, else this month. Reset each time the calendar opens.
  const [month, setMonth] = useState(() => selected ?? new Date());

  const today = toDateOnly(new Date());
  const days = useMemo(() => monthGrid(month), [month]);
  const fmt = useMemo(
    () => ({
      field: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }),
      title: new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }),
      weekday: new Intl.DateTimeFormat(locale, { weekday: "short" }),
      full: new Intl.DateTimeFormat(locale, { dateStyle: "full" }),
    }),
    [locale],
  );

  function pick(day: Date) {
    onChange(toDateOnly(day));
    setOpen(false);
  }

  function shiftMonth(by: number) {
    setMonth((m) => new Date(m.getFullYear(), m.getMonth() + by, 1));
  }

  return (
    <div className={cn("relative", className)}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setMonth(selected ?? new Date());
          setOpen(next);
        }}
      >
        <PopoverTrigger
          id={id}
          disabled={disabled}
          className={cn(
            "flex h-9 w-full items-center gap-2 rounded-lg border border-border bg-muted px-2.5 text-left text-sm outline-none transition-colors",
            "hover:border-primary/60 focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50",
            selected ? "text-foreground" : "text-muted-foreground",
            // Room for the clear button, which sits over the field's right end.
            selected && "pr-8",
          )}
        >
          <CalendarDays className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{selected ? fmt.field.format(selected) : (placeholder ?? t("pick"))}</span>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto gap-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("previousMonth")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <p className="text-sm font-medium text-popover-foreground" aria-live="polite">
              {fmt.title.format(month)}
            </p>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("nextMonth")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <div role="grid" aria-label={fmt.title.format(month)} className="grid grid-cols-7 gap-0.5">
            {days.slice(0, 7).map((d) => (
              <span key={`h${d.getDay()}`} role="columnheader" className="py-1 text-center text-[11px] font-medium text-muted-foreground">
                {fmt.weekday.format(d)}
              </span>
            ))}
            {days.map((d) => {
              const key = toDateOnly(d);
              const inMonth = d.getMonth() === month.getMonth();
              const isSelected = key === value;
              const isToday = key === today;
              return (
                <button
                  key={key}
                  type="button"
                  role="gridcell"
                  aria-selected={isSelected}
                  aria-label={fmt.full.format(d)}
                  onClick={() => pick(d)}
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-md text-sm tabular-nums transition-colors",
                    isSelected
                      ? "bg-primary font-semibold text-primary-foreground"
                      : inMonth
                        ? "text-popover-foreground hover:bg-muted"
                        : "text-muted-foreground/50 hover:bg-muted",
                    isToday && !isSelected && "ring-1 ring-primary/60",
                  )}
                >
                  {d.getDate()}
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-border pt-2">
            <button
              type="button"
              onClick={() => pick(new Date())}
              className="rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10"
            >
              {t("today")}
            </button>
            {selected && (
              <button
                type="button"
                onClick={() => {
                  onChange("");
                  setOpen(false);
                }}
                className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {t("clear")}
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {selected && !disabled && (
        <button
          type="button"
          onClick={() => onChange("")}
          className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
          aria-label={t("clear")}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
