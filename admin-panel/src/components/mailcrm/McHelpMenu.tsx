"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { t } from "@/i18n";
import { Icon } from "@/components/icons";
import { mcFetch } from "./mc-api";
import { useMcToast } from "./McToast";
import McModal from "./McModal";
import { copyText } from "./hooks";
import { startTour } from "./McTour";

interface About {
  version: string;
  mode: "production" | "development";
}

/**
 * MailCRM's Help menu (Quickly's sidebar Help): App tour, Deliverability tips, and About & docs.
 * Quickly's "Report a Bug" opened an issue on its author's GitHub with the version filled in; here
 * About shows the version and where the guide is, and copies the same details for a report.
 */
export default function McHelpMenu() {
  const h = t.mailcrm.help;
  const [open, setOpen] = useState(false);
  const [about, setAbout] = useState(false);
  const id = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Outside click and Escape close the menu; arrows move between its items.
  useEffect(() => {
    if (!open) return;
    const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus();
    function onDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const all = items();
        const at = all.indexOf(document.activeElement as HTMLElement);
        const next = e.key === "ArrowDown" ? (at + 1) % all.length : (at - 1 + all.length) % all.length;
        all[next]?.focus();
      }
      if (e.key === "Tab") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="mc-help" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="btn-ghost btn-small mc-help-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={`${id}-menu`}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="info" size={15} /> {h.button}
      </button>
      {open && (
        <div className="mc-help-menu" role="menu" id={`${id}-menu`} aria-label={h.menuLabel} ref={menuRef}>
          <button
            type="button"
            role="menuitem"
            className="mc-help-item"
            onClick={() => {
              setOpen(false);
              startTour();
            }}
          >
            <Icon name="play" size={15} /> {h.tour}
          </button>
          <Link href="/mailcrm/deliverability-tips" role="menuitem" className="mc-help-item" onClick={() => setOpen(false)}>
            <Icon name="star" size={15} /> {h.tips}
          </Link>
          <button
            type="button"
            role="menuitem"
            className="mc-help-item"
            onClick={() => {
              setOpen(false);
              setAbout(true);
            }}
          >
            <Icon name="list" size={15} /> {h.about}
          </button>
        </div>
      )}
      {about && <AboutDialog onClose={() => setAbout(false)} />}
    </div>
  );
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const h = t.mailcrm.help;
  const toast = useMcToast();
  const [info, setInfo] = useState<About | null>(null);
  useEffect(() => {
    void mcFetch<About>("settings/about")
      .then(setInfo)
      .catch(() => setInfo({ version: h.unknown, mode: "production" }));
  }, [h.unknown]);

  async function copyDetails() {
    const lines = [
      `MailCRM ${info?.version ?? h.unknown} (${info?.mode ?? h.unknown})`,
      `Page: ${window.location.pathname}${window.location.hash}`,
      `Browser: ${navigator.userAgent}`,
      `Time: ${new Date().toISOString()}`,
    ];
    if (await copyText(lines.join("\n"))) toast.ok(h.detailsCopied);
    else toast.err(t.mailcrm.common.copyFailed);
  }

  return (
    <McModal
      title={h.aboutTitle}
      onClose={onClose}
      size="sm"
      footer={
        <button type="button" className="btn-ghost btn-small" onClick={onClose}>
          {t.mailcrm.common.close}
        </button>
      }
    >
      <dl className="mc-kv mc-about-kv">
        <dt>{h.version}</dt>
        <dd className="mc-mono">{info ? info.version : "…"}</dd>
        <dt>{h.mode}</dt>
        <dd>{info ? h.modes[info.mode] : "…"}</dd>
      </dl>
      <h4 className="mc-subhead">{h.docs}</h4>
      <p className="hint">{h.docsBody}</p>
      <button type="button" className="btn-ghost btn-small" onClick={() => void copyDetails()} disabled={!info}>
        <Icon name="copy" size={14} /> {h.copyDetails}
      </button>
      <p className="hint">{h.detailsHint}</p>
    </McModal>
  );
}
