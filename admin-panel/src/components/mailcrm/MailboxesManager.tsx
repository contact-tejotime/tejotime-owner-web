"use client";

import { useCallback, useRef, useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import MailboxCard, { mailboxStatus } from "./MailboxCard";
import MailboxDetail from "./MailboxDetail";
import MailboxEditForm, { type EditFormHandle } from "./MailboxEditForm";
import { mcFetch } from "./mc-api";
import { useVisibleInterval } from "./hooks";
import type { Mailbox, ServerInfo } from "./types";

const mb = () => t.mailcrm.mailboxes;
/** Sent-today counts move with every send; a minute is fresh enough for a list. */
const REFRESH_MS = 60_000;

/**
 * Settings → Mailbox (it was its own Mailboxes page until 2026-12-11, when the owner moved it into
 * Settings because MailCRM sends from one address). One mailbox fills the section: its details, or
 * its Edit form. With more than one in MAILCRM_MAILBOXES, the summary bar and the list come back on
 * the left. Mailboxes are added and removed in env, not here. The list refreshes every minute while
 * the tab is visible.
 */
export default function MailboxesManager({
  initial,
  open,
  serverInfo,
}: {
  initial: Mailbox[];
  open?: string | null;
  /** settings/server-info, for the Edit form's Tracking line; null when it did not load. */
  serverInfo: ServerInfo | null;
}) {
  const [list, setList] = useState<Mailbox[]>(initial);
  // ?mailbox= (from Health's "Fix it" or a notification) opens that mailbox; otherwise the first.
  const [selectedId, setSelectedId] = useState<string | null>(() => (open && initial.some((b) => b.id === open) ? open : (initial[0]?.id ?? null)));
  const [editing, setEditing] = useState(false);
  const formRef = useRef<EditFormHandle>(null);

  const reload = useCallback(async () => {
    try {
      setList(await mcFetch<Mailbox[]>("mailboxes"));
    } catch {
      /* keep the list on screen; the next refresh tries again */
    }
  }, []);
  useVisibleInterval(reload, REFRESH_MS);

  const selected = list.find((b) => b.id === selectedId) ?? null;

  function upsert(m: Mailbox) {
    setList((xs) => (xs.some((x) => x.id === m.id) ? xs.map((x) => (x.id === m.id ? m : x)) : [...xs, m]));
  }

  function select(id: string) {
    if (id === selectedId) return;
    const go = () => {
      setEditing(false);
      setSelectedId(id);
    };
    if (editing && formRef.current) formRef.current.requestClose(go);
    else go();
  }

  const counts = list.reduce(
    (acc, b) => {
      const s = mailboxStatus(b);
      if (s === "paused") acc.paused++;
      else if (s === "failing") acc.failing++;
      else acc.active++;
      acc.sent += b.sentToday;
      if (!b.paused) acc.cap += b.effectiveMaxPerDay;
      return acc;
    },
    { active: 0, paused: 0, failing: 0, sent: 0, cap: 0 },
  );

  const panel = (
    <div className="section mc-panel">
      {!selected ? (
        <p className="empty-note">{mb().select}</p>
      ) : editing ? (
        <MailboxEditForm
          key={selected.id}
          ref={formRef}
          mailbox={selected}
          serverInfo={serverInfo}
          onSaved={upsert}
          onDone={() => setEditing(false)}
        />
      ) : (
        <MailboxDetail
          key={selected.id}
          mailbox={selected}
          canMove={list.some((x) => x.id !== selected.id && !x.detached && !x.paused)}
          onChanged={upsert}
          onEdit={() => setEditing(true)}
          onDeleted={(id) => {
            const rest = list.filter((x) => x.id !== id);
            setList(rest);
            setSelectedId(rest[0]?.id ?? null);
          }}
        />
      )}
    </div>
  );

  // id="mailbox": the Settings section, for "On this page" and ?section=mailbox links.
  return (
    <div id="mailbox">
      <div className="toolbar-row mc-toolbar">
        <h3 className="mc-section-title">{list.length > 1 ? mb().heading : mb().headingOne}</h3>
        <button type="button" className="btn-ghost btn-small" onClick={reload} aria-label={t.mailcrm.common.refresh}>
          <Icon name="rotateCcw" size={14} />
        </button>
      </div>

      {list.length === 0 ? (
        <div className="section">
          <p className="empty-note">{mb().empty}</p>
          <p className="hint">{mb().emptyHint}</p>
        </div>
      ) : list.length === 1 ? (
        panel
      ) : (
        <>
          <div className="summary-bar">
            {format(mb().summary, {
              total: list.length,
              active: counts.active,
              paused: counts.paused,
              failing: counts.failing,
              sent: counts.sent,
              cap: counts.cap,
            })}
          </div>
          <div className="mc-split">
            <div className="mc-mailbox-list">
              {list.map((b) => (
                <MailboxCard key={b.id} mailbox={b} selected={b.id === selectedId} onSelect={() => select(b.id)} />
              ))}
            </div>
            {panel}
          </div>
        </>
      )}
    </div>
  );
}
