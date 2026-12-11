"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t, format } from "@/i18n";
import { Icon, type IconName } from "@/components/icons";

/** Help → App tour fires this to open the tour again. */
export const START_TOUR_EVENT = "mailcrm:start-tour";
const DONE_KEY = "mailcrm.tourDone";

const ICONS: Record<string, IconName> = {
  welcome: "sparkles",
  mailboxes: "mail",
  campaigns: "send",
  leads: "users",
  scheduling: "calendar",
  tracking: "eye",
  analytics: "activity",
};

export function startTour() {
  window.dispatchEvent(new Event(START_TOUR_EVENT));
}

function tourDone(): boolean {
  try {
    return localStorage.getItem(DONE_KEY) === "1";
  } catch {
    // Storage blocked: don't keep popping up a tour that can never be marked done.
    return true;
  }
}

/**
 * MailCRM's seven-step tour (Quickly's onboarding): it opens by itself the first time MailCRM is
 * used in this browser, and again from Help → App tour. ← and → move, Enter goes on, Esc (or Skip,
 * or the ×) closes it; each dot jumps to its step. Finishing or skipping is remembered here.
 */
export default function McTour() {
  const tr = t.mailcrm.tour;
  const steps = tr.steps;
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  const id = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // After hydration: the server can't know whether this browser has seen the tour.
    const first = window.setTimeout(() => {
      if (!tourDone()) {
        setI(0);
        setOpen(true);
      }
    }, 0);
    const onStart = () => {
      setI(0);
      setOpen(true);
    };
    window.addEventListener(START_TOUR_EVENT, onStart);
    return () => {
      window.clearTimeout(first);
      window.removeEventListener(START_TOUR_EVENT, onStart);
    };
  }, []);

  const last = i === steps.length - 1;

  function close() {
    setOpen(false);
    try {
      localStorage.setItem(DONE_KEY, "1");
    } catch {
      // Private mode: it will simply show again next time.
    }
  }

  // Keys while the tour is open; focus starts on Next and Tab stays inside the card.
  const stateRef = useRef({ i, last });
  useEffect(() => {
    stateRef.current = { i, last };
  });
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    nextRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      const { i: at, last: end } = stateRef.current;
      const onControl = (e.target as HTMLElement | null)?.closest?.("button");
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (end) close();
        else setI(at + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (at > 0) setI(at - 1);
      } else if (e.key === "Enter" && !onControl) {
        e.preventDefault();
        if (end) close();
        else setI(at + 1);
      } else if (e.key === "Tab" && cardRef.current) {
        const all = Array.from(cardRef.current.querySelectorAll<HTMLElement>("button:not([disabled])"));
        if (!all.length) return;
        const first = all[0];
        const lastEl = all[all.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;
  const step = steps[i];

  return createPortal(
    <div className="confirm-overlay mc-tour-overlay">
      <div className="confirm-card mc-tour" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-desc`} ref={cardRef}>
        <button type="button" className="mc-icon-btn mc-tour-close" aria-label={tr.close} onClick={close}>
          <Icon name="x" size={18} />
        </button>
        <div className="mc-tour-body">
          <div className="mc-tour-count">{format(tr.stepOf, { n: i + 1, total: steps.length })}</div>
          <div className="mc-tour-head">
            <span className="mc-tour-icon" aria-hidden="true">
              <Icon name={ICONS[step.id] ?? "info"} size={26} />
            </span>
            <div>
              <h2 id={`${id}-title`}>{step.title}</h2>
              <p className="mc-tour-sub">{step.subtitle}</p>
            </div>
          </div>
          <p id={`${id}-desc`} className="mc-tour-desc">
            {step.description}
          </p>
          <ul className="mc-tour-list">
            {step.highlights.map((h) => (
              <li key={h}>
                <span className="mc-tour-tick" aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
                {h}
              </li>
            ))}
          </ul>
          {step.tip && (
            <div className="alert warn mc-tour-tip">
              <strong>{tr.tip}</strong> {step.tip}
            </div>
          )}
        </div>
        <div className="mc-tour-foot">
          <div className="mc-tour-dots">
            {steps.map((s, n) => (
              <button
                key={s.id}
                type="button"
                className={`mc-tour-dot ${n === i ? "is-current" : n < i ? "is-done" : ""}`}
                aria-label={format(tr.goTo, { n: n + 1, title: s.title })}
                aria-current={n === i ? "step" : undefined}
                onClick={() => setI(n)}
              />
            ))}
          </div>
          <div className="mc-tour-actions">
            {i === 0 ? (
              <button type="button" className="btn-ghost btn-small" onClick={close}>
                {tr.skip}
              </button>
            ) : (
              <button type="button" className="btn-ghost btn-small" onClick={() => setI(i - 1)}>
                {tr.back}
              </button>
            )}
            <button ref={nextRef} type="button" className="btn-primary btn-small" onClick={() => (last ? close() : setI(i + 1))}>
              {last ? tr.done : tr.next}
            </button>
          </div>
        </div>
        <p className="mc-tour-keys hint">{tr.keys}</p>
      </div>
    </div>,
    document.body,
  );
}
