"use client";

import { useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { WhatsAppTemplate } from "@/lib/types";
import Button from "@/components/ui/Button";
import { t } from "@/i18n";

/**
 * Template + date range (+ status) for the History and Failed tabs. Written to the query string
 * like DateRangeFilter, so the server component re-reads with them and the `tab` key survives.
 */
export default function WhatsAppFilters({
  templates,
  values,
  statusOptions,
}: {
  templates: WhatsAppTemplate[];
  values: { template: string; from: string; to: string; status?: string };
  statusOptions?: { value: string; label: string }[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [template, setTemplate] = useState(values.template);
  const [from, setFrom] = useState(values.from);
  const [to, setTo] = useState(values.to);
  const [status, setStatus] = useState(values.status ?? "");
  const [pending, startTransition] = useTransition();

  function apply() {
    const params = new URLSearchParams(searchParams.toString());
    const set = (k: string, v: string) => (v ? params.set(k, v) : params.delete(k));
    set("template", template);
    set("from", from);
    set("to", to);
    if (statusOptions) set("status", status);
    const qs = params.toString();
    startTransition(() => router.replace(qs ? `${pathname}?${qs}` : pathname));
  }

  return (
    <div className="filter-row">
      <select value={template} onChange={(e) => setTemplate(e.target.value)} aria-label={t.whatsapp.colTemplate}>
        <option value="">{t.whatsapp.allTemplates}</option>
        {templates.map((tpl) => (
          <option key={tpl.name} value={tpl.name}>
            {tpl.label}
          </option>
        ))}
      </select>
      <label className="wa-inline">
        {t.dateRange.from}
        <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label className="wa-inline">
        {t.dateRange.to}
        <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
      </label>
      {statusOptions && (
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t.whatsapp.colStatus}>
          <option value="">{t.dateRange.allStatuses}</option>
          {statusOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      <Button type="button" className="btn-add" onClick={apply} loading={pending}>
        {t.common.apply}
      </Button>
    </div>
  );
}
