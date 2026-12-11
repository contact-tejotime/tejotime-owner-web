"use client";

import { t, format } from "@/i18n";
import type { Mailbox } from "./types";

const mb = () => t.mailcrm.mailboxes;

/** Quickly's status order: paused first, then failing, then never tested, else active. */
export function mailboxStatus(b: Mailbox): "paused" | "failing" | "unknown" | "active" {
  if (b.paused) return "paused";
  if (b.health === "failing" || !b.connected) return "failing";
  if (b.health === "unknown") return "unknown";
  return "active";
}

const STATUS_CLASS = { active: "badge-active", paused: "badge-amber", failing: "badge-red", unknown: "badge-inactive" } as const;

export function StatusBadges({ mailbox: b }: { mailbox: Mailbox }) {
  const status = mailboxStatus(b);
  return (
    <div className="mc-badges">
      <span className={`badge ${STATUS_CLASS[status]}`}>{mb().status[status]}</span>
      {b.detached && <span className="badge badge-amber">{mb().status.detached}</span>}
    </div>
  );
}

/** A mailbox in the list: who it is, its status, warm-up stage and today's sending. */
export default function MailboxCard({ mailbox: b, selected, onSelect }: { mailbox: Mailbox; selected: boolean; onSelect: () => void }) {
  const pct = b.effectiveMaxPerDay > 0 ? Math.min(100, Math.round((b.sentToday / b.effectiveMaxPerDay) * 100)) : 0;
  return (
    <button type="button" className={`mc-mailbox-card ${selected ? "selected" : ""}`} onClick={onSelect} aria-pressed={selected}>
      <div className="mc-mailbox-top">
        <MailboxMark email={b.email} />
        <div className="mc-mailbox-id">
          <b>{b.displayName || b.email}</b>
          {b.displayName && <span className="mc-muted">{b.email}</span>}
        </div>
      </div>
      <StatusBadges mailbox={b} />
      {b.rampUpEnabled && b.rampUpDay !== null && (
        <div className="mc-mailbox-meta">{format(mb().warmupStage, { day: b.rampUpDay, limit: b.effectiveMaxPerDay })}</div>
      )}
      <div className="mc-progress-row">
        <div className="progress">
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <span className="mc-nowrap mc-muted">{format(mb().sentToday, { sent: b.sentToday, cap: b.effectiveMaxPerDay })}</span>
      </div>
    </button>
  );
}

/** The mailbox's initial in a circle (no third-party logos). */
export function MailboxMark({ email, size = 28 }: { email: string; size?: number }) {
  return (
    <span className="mc-mailbox-mark" style={{ width: size, height: size, fontSize: size * 0.45 }} aria-hidden>
      {(email[0] ?? "@").toUpperCase()}
    </span>
  );
}
