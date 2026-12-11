"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { t } from "@/i18n";
import { Icon } from "@/components/icons";

type Tone = "ok" | "err" | "info" | "warn";
interface Toast {
  id: number;
  tone: Tone;
  text: string;
}
export interface ToastApi {
  ok: (text: string) => void;
  err: (text: string) => void;
  info: (text: string) => void;
  warn: (text: string) => void;
}

const Ctx = createContext<ToastApi | null>(null);

/** How long a toast stays: errors longer, since they usually need reading. */
const LIFE_MS: Record<Tone, number> = { ok: 4000, info: 5000, warn: 7000, err: 9000 };
const MAX = 4;

/**
 * MailCRM's toasts: short results of an action ("Saved", "Test email sent"), in the alert colours.
 * A blank message is never shown (Quickly showed empty toasts). Errors are announced assertively.
 */
export function McToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (tone: Tone, text: string) => {
      if (!text.trim()) return;
      const id = next.current++;
      setItems((xs) => [...xs.slice(-(MAX - 1)), { id, tone, text }]);
      setTimeout(() => dismiss(id), LIFE_MS[tone]);
    },
    [dismiss],
  );
  const api = useMemo<ToastApi>(
    () => ({
      ok: (s) => push("ok", s),
      err: (s) => push("err", s),
      info: (s) => push("info", s),
      warn: (s) => push("warn", s),
    }),
    [push],
  );

  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="mc-toasts" aria-live="polite">
        {items.map((x) => (
          <div key={x.id} className={`mc-toast alert ${x.tone}`} role={x.tone === "err" ? "alert" : "status"}>
            <span>{x.text}</span>
            <button type="button" className="mc-icon-btn" aria-label={t.mailcrm.common.dismiss} onClick={() => dismiss(x.id)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useMcToast(): ToastApi {
  const api = useContext(Ctx);
  if (!api) throw new Error("useMcToast must be used inside McToastProvider (the MailCRM layout)");
  return api;
}
