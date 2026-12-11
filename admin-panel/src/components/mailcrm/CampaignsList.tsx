"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { DndContext, PointerSensor, KeyboardSensor, useSensor, useSensors, closestCenter, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, useSortable, arrayMove, verticalListSortingStrategy, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import { campaignState, STATE_BADGE, stateLabel, progressOf, reasonLine } from "./campaign-utils";
import type { Campaign } from "./types";

type Sort = "priority" | "name" | "created";
const PAGE_SIZE = 25;
/** Quickly's limit for drag reordering. */
const REORDER_MAX = 1000;

type Pending = { kind: "start" | "pause" | "resume" | "duplicate" | "delete"; campaign: Campaign } | null;

/**
 * MailCRM → Campaigns. Under the priority strategy the order is the priority (top = first claim on
 * mailbox capacity), so the rows can be dragged and the order saved. Search and the other sorts
 * hide that order, so dragging is off while they are in use.
 */
export default function CampaignsList({ initial, strategy }: { initial: Campaign[]; strategy: "priority" | "round_robin" }) {
  const toast = useMcToast();
  const c = t.mailcrm.campaigns;
  const [campaigns, setCampaigns] = useState(initial);
  const [order, setOrder] = useState<string[]>(() => initial.map((x) => x.id));
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<Sort>("priority");
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);

  const savedOrder = useMemo(() => campaigns.map((x) => x.id), [campaigns]);
  const orderChanged = order.join() !== savedOrder.join();
  const isPriority = strategy === "priority";
  const canReorder = isPriority && sort === "priority" && !search.trim() && campaigns.length <= REORDER_MAX;

  const byId = useMemo(() => new Map(campaigns.map((x) => [x.id, x])), [campaigns]);
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    let list = order.map((id) => byId.get(id)).filter((x): x is Campaign => !!x);
    if (needle) list = list.filter((x) => x.name.toLowerCase().includes(needle));
    if (sort === "name") list = [...list].sort((a, b) => a.name.localeCompare(b.name));
    if (sort === "created") list = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return list;
  }, [order, byId, search, sort]);

  // While dragging is possible every row is on one page, so a move can cross what would be pages.
  const paged = !canReorder;
  const lastPage = paged ? Math.max(1, Math.ceil(rows.length / PAGE_SIZE)) : 1;
  const current = Math.min(page, lastPage);
  const visible = paged ? rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE) : rows;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  async function reload() {
    const list = await mcFetch<Campaign[]>("campaigns");
    setCampaigns(list);
    setOrder(list.map((x) => x.id));
  }

  function onDragEnd(e: DragEndEvent) {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const from = order.indexOf(String(active.id));
    const to = order.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    setOrder(arrayMove(order, from, to));
  }

  async function saveOrder() {
    setSavingOrder(true);
    try {
      await mcFetch("campaigns/reorder", { method: "POST", body: { campaignIds: order } });
      await reload();
      toast.ok(c.toasts.orderSaved);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSavingOrder(false);
    }
  }

  async function confirmPending() {
    if (!pending) return;
    const { kind, campaign } = pending;
    setBusy(true);
    try {
      if (kind === "start" || kind === "pause" || kind === "resume") {
        // Start and Resume are the same change: unpaused, the campaign's leads are queued.
        await mcFetch(`campaigns/${campaign.id}`, { method: "PATCH", body: { paused: kind === "pause" } });
        toast.ok(format({ start: c.toasts.started, pause: c.toasts.paused, resume: c.toasts.resumed }[kind], { name: campaign.name }));
      } else if (kind === "duplicate") {
        const copy = await mcFetch<Campaign>(`campaigns/${campaign.id}/duplicate`, { method: "POST" });
        toast.ok(format(c.toasts.duplicated, { name: copy.name }));
      } else {
        await mcFetch(`campaigns/${campaign.id}`, { method: "DELETE" });
        toast.ok(format(c.toasts.deleted, { name: campaign.name }));
      }
      setPending(null);
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const confirmText = pending && c.confirm[pending.kind];

  return (
    <>
      <div className="mc-toolbar">
        <div className="search-box">
          <Icon name="search" size={14} />
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={c.search}
            aria-label={c.search}
          />
        </div>
        <label className="mc-inline-field">
          <span>{c.sortLabel}</span>
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="priority">{c.sort.priority}</option>
            <option value="name">{c.sort.name}</option>
            <option value="created">{c.sort.created}</option>
          </select>
        </label>
        <div className="mc-toolbar-end">
          <Link href="/mailcrm/campaigns/new" className="btn-primary btn-small">
            <Icon name="plus" size={14} /> {c.new}
          </Link>
        </div>
      </div>

      <div className="alert info mc-strategy">
        {isPriority ? c.strategyPriority : c.strategyRoundRobin}{" "}
        <Link href="/mailcrm/settings?section=strategy" className="btn-link">
          {c.changeStrategy}
        </Link>
        {isPriority && !canReorder && campaigns.length > 1 && <div className="hint">{c.reorderNeeds}</div>}
      </div>

      {campaigns.length === 0 ? (
        <div className="empty-note mc-empty">
          <p>{c.empty}</p>
          <Link href="/mailcrm/campaigns/new" className="btn-primary btn-small">
            <Icon name="plus" size={14} /> {c.new}
          </Link>
        </div>
      ) : rows.length === 0 ? (
        <p className="empty-note">{c.noMatch}</p>
      ) : (
        <div className="table-wrap">
          <DndContext id="mc-campaign-order" sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <table className="store-table mc-campaign-table">
              <thead>
                <tr>
                  {isPriority && (
                    <>
                      <th className="mc-col-handle" aria-label={c.cols.drag} />
                      <th className="mc-col-num">#</th>
                    </>
                  )}
                  <th>{c.cols.name}</th>
                  <th>{c.cols.status}</th>
                  <th>{c.cols.progress}</th>
                  <th className="mc-num">{c.cols.replies}</th>
                  <th aria-label={c.cols.actions} />
                </tr>
              </thead>
              <SortableContext items={visible.map((x) => x.id)} strategy={verticalListSortingStrategy}>
                <tbody>
                  {visible.map((x) => (
                    <CampaignRow
                      key={x.id}
                      campaign={x}
                      showPriority={isPriority}
                      draggable={canReorder}
                      position={order.indexOf(x.id)}
                      onAsk={(kind) => setPending({ kind, campaign: x })}
                    />
                  ))}
                </tbody>
              </SortableContext>
            </table>
          </DndContext>
        </div>
      )}

      {canReorder && orderChanged && (
        <div className="mc-toolbar mc-gap-top">
          <Button type="button" className="btn-primary btn-small" loading={savingOrder} onClick={() => void saveOrder()}>
            {c.saveOrder}
          </Button>
          <button type="button" className="btn-ghost btn-small" onClick={() => setOrder(savedOrder)} disabled={savingOrder}>
            {c.resetOrder}
          </button>
          <span className="mc-warn-text">{c.unsavedOrder}</span>
        </div>
      )}

      {paged && lastPage > 1 && (
        <div className="mc-pager">
          <button type="button" className="btn-ghost btn-small" disabled={current <= 1} onClick={() => setPage(current - 1)}>
            {t.mailcrm.common.previous}
          </button>
          <span>{format(t.mailcrm.common.pageOf, { page: current, pages: lastPage })}</span>
          <button type="button" className="btn-ghost btn-small" disabled={current >= lastPage} onClick={() => setPage(current + 1)}>
            {t.mailcrm.common.next}
          </button>
          <span className="mc-muted">{plural(rows.length, c.countOne, c.count)}</span>
        </div>
      )}

      {pending && confirmText && (
        <McConfirm
          title={format(confirmText.title, { name: pending.campaign.name })}
          body={confirmText.body}
          confirmLabel={confirmText.confirm}
          danger={pending.kind === "delete"}
          busy={busy}
          onConfirm={() => void confirmPending()}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  );
}

function CampaignRow({
  campaign: x,
  showPriority,
  draggable,
  position,
  onAsk,
}: {
  campaign: Campaign;
  showPriority: boolean;
  draggable: boolean;
  position: number;
  onAsk: (kind: "start" | "pause" | "resume" | "duplicate" | "delete") => void;
}) {
  const c = t.mailcrm.campaigns;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: x.id, disabled: !draggable });
  const state = campaignState(x);
  const progress = progressOf(x);
  const reasons = reasonLine(x);
  const replyRate = x.stats.emailsSent ? Math.round((x.stats.replies / x.stats.emailsSent) * 100) : 0;

  return (
    <tr
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={isDragging ? "mc-dragging" : undefined}
    >
      {showPriority && (
        <>
          <td className="mc-col-handle">
            <button
              type="button"
              className={`mc-drag ${draggable ? "" : "off"}`}
              aria-label={format(c.dragHandle, { name: x.name })}
              disabled={!draggable}
              {...attributes}
              {...listeners}
            >
              <Icon name="moreVertical" size={14} />
              <Icon name="moreVertical" size={14} />
            </button>
          </td>
          <td className="mc-col-num mc-muted">{position + 1}</td>
        </>
      )}
      <td>
        <Link href={`/mailcrm/campaigns/${x.id}`} className="mc-campaign-name">
          {x.name}
        </Link>
      </td>
      <td>
        <span className={`badge ${STATE_BADGE[state]}`}>{stateLabel(state)}</span>
      </td>
      <td className="mc-progress-cell">
        <div className={`progress mc-progress-${state}`}>
          <div className="progress-fill" style={{ width: `${Math.round(progress.fraction * 100)}%` }} />
        </div>
        <div className="mc-progress-caption">{progress.caption}</div>
        {reasons && <div className="mc-progress-reason">{reasons}</div>}
      </td>
      <td className="mc-num">
        {x.stats.replies} <span className="mc-muted">({replyRate}%)</span>
      </td>
      <td>
        <div className="row-actions mc-row-actions">
          <Link href={`/mailcrm/campaigns/${x.id}`} className="btn-ghost btn-small">
            {c.actions.view}
          </Link>
          {state === "notStarted" ? (
            <button type="button" className="btn-primary btn-small" onClick={() => onAsk("start")} disabled={x.stats.sequences === 0} title={x.stats.sequences === 0 ? t.mailcrm.campaignDetail.startNeedsStep : undefined}>
              {c.actions.start}
            </button>
          ) : (
            <button type="button" className="btn-ghost btn-small" onClick={() => onAsk(x.paused ? "resume" : "pause")}>
              {x.paused ? c.actions.resume : c.actions.pause}
            </button>
          )}
          <button type="button" className="btn-ghost btn-small" onClick={() => onAsk("duplicate")}>
            {c.actions.duplicate}
          </button>
          <button type="button" className="btn-danger btn-small" onClick={() => onAsk("delete")}>
            {c.actions.delete}
          </button>
        </div>
      </td>
    </tr>
  );
}
