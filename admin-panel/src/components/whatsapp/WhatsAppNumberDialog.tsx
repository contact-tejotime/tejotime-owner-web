"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t, format } from "@/i18n";
import Spinner from "@/components/ui/Spinner";
import { errorMessage, waFetch } from "./wa-api";

/**
 * "Edit WhatsApp number": a marketing-only number for a store. The store's own number is its web
 * address and is locked (409 PHONE_LOCKED on the store form), so a wrong or non-WhatsApp number is
 * fixed here instead; clearing it goes back to the store's own. The server validates it again.
 */
export default function WhatsAppNumberDialog({
  storeId,
  storeName,
  businessPhone,
  current,
  onSaved,
  onCancel,
}: {
  storeId: string;
  storeName: string;
  /** The store's own number, digits, shown so the owner knows what is being replaced. */
  businessPhone: string | null;
  /** The current override, digits, or null. */
  current: string | null;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const inputId = useId();
  const [value, setValue] = useState(current ? `+${current}` : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => prev?.focus?.();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) onCancel();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  async function save(phone: string | null) {
    if (phone !== null) {
      let digits = phone.replace(/\D/g, "");
      // A bare 10-digit Indian mobile gets its country code.
      if (digits.length === 10) digits = `91${digits}`;
      if (digits.length < 8 || digits.length > 15) {
        setError(t.whatsapp.numberInvalid);
        return;
      }
      phone = digits;
    }
    setBusy(true);
    setError(null);
    try {
      await waFetch(`stores/${storeId}/whatsapp-phone`, { method: "PUT", body: { phone } });
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="confirm-overlay" onClick={() => !busy && onCancel()}>
      <div className="confirm-card" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <h3 id={titleId}>{format(t.whatsapp.numberDialogTitle, { name: storeName || t.common.unnamed })}</h3>
        <p>{format(t.whatsapp.numberDialogBody, { phone: businessPhone ? `+${businessPhone}` : t.common.dash })}</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(value);
          }}
        >
          <div className="wa-field">
            <label htmlFor={inputId}>{t.whatsapp.numberLabel}</label>
            <input
              id={inputId}
              ref={inputRef}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              placeholder={t.whatsapp.numberPlaceholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={busy}
            />
            {error && (
              <p className="wa-field-error" role="alert">
                {error}
              </p>
            )}
          </div>
          <div className="confirm-actions">
            {current && (
              <button type="button" className="btn-link" onClick={() => save(null)} disabled={busy}>
                {t.whatsapp.numberClear}
              </button>
            )}
            <button type="button" className="btn-ghost" onClick={onCancel} disabled={busy}>
              {t.confirm.cancel}
            </button>
            <button type="submit" className="btn-primary" disabled={busy || !value.trim()} aria-busy={busy || undefined}>
              {busy && <Spinner className="btn-spinner" />}
              {busy ? t.confirm.working : t.whatsapp.numberSave}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
