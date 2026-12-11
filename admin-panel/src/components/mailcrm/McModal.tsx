"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "@/i18n";
import { Icon } from "@/components/icons";

/**
 * Open MailCRM modals, innermost last. Escape closes only the top one, so a confirm opened from
 * inside a form closes alone and leaves the form open.
 */
const stack: string[] = [];

const FOCUSABLE = 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]';

/**
 * A modal with a free-form body: ConfirmDialog takes only a sentence, and MailCRM's dialogs hold
 * forms, choices and reports. It behaves like ConfirmDialog: portalled to <body>, focus moved in
 * and given back on close, Tab trapped, and the overlay or Escape closes it unless `busy`.
 */
export default function McModal({
  title,
  children,
  footer,
  onClose,
  busy = false,
  size = "md",
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  size?: "sm" | "md" | "lg";
}) {
  const id = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  // Read inside the key handler, so a new onClose each render doesn't re-register it.
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  useEffect(() => {
    closeRef.current = onClose;
    busyRef.current = busy;
  });

  useEffect(() => {
    stack.push(id);
    const prev = document.activeElement as HTMLElement | null;
    const body = cardRef.current?.querySelector<HTMLElement>(`.mc-modal-body :is(${FOCUSABLE})`);
    (body ?? cardRef.current?.querySelector<HTMLElement>(FOCUSABLE))?.focus();

    function onKey(e: KeyboardEvent) {
      if (stack[stack.length - 1] !== id) return;
      if (e.key === "Escape") {
        if (!busyRef.current) closeRef.current();
        return;
      }
      if (e.key === "Tab" && cardRef.current) {
        const all = Array.from(cardRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (!all.length) return;
        const first = all[0];
        const last = all[all.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const i = stack.lastIndexOf(id);
      if (i >= 0) stack.splice(i, 1);
      prev?.focus?.();
    };
  }, [id]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="confirm-overlay"
      // mousedown, not click: a text selection dragged out of an input must not close the form.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className={`confirm-card mc-modal mc-modal-${size}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        ref={cardRef}
      >
        <div className="mc-modal-head">
          <h3 id={`${id}-title`}>{title}</h3>
          <button type="button" className="mc-icon-btn" aria-label={t.mailcrm.common.close} onClick={onClose} disabled={busy}>
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="mc-modal-body">{children}</div>
        {footer && <div className="confirm-actions mc-modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
