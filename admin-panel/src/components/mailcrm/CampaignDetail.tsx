"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import CampaignForm from "./CampaignForm";
import SequenceEditor from "./SequenceEditor";
import CampaignLeads from "./CampaignLeads";
import CampaignQueue from "./CampaignQueue";
import CampaignBatches from "./CampaignBatches";
import CampaignAnalytics from "./CampaignAnalytics";
import { campaignState, STATE_BADGE, stateLabel, campaignToInput, daysSummary, notStarted, CAMPAIGN_TABS, type CampaignTab } from "./campaign-utils";
import type { Campaign, Mailbox, Step } from "./types";

/**
 * One campaign. The tab is in the URL (?tab=), so a reload or a shared link opens the same tab;
 * the Leads tab can send the owner to the Queue tab for one lead (?tab=queue&lead=…), and the
 * Batches tab to the Leads tab for one batch (?tab=leads&batch=…).
 */
export default function CampaignDetail({
  initial,
  initialSteps,
  mailboxes,
  tab: initialTab,
  leadFilter: initialLead,
  batchFilter: initialBatch,
  timeOffsetDays,
}: {
  initial: Campaign;
  initialSteps: Step[];
  mailboxes: Mailbox[];
  tab: CampaignTab;
  leadFilter: string | null;
  /** The Leads tab's batch filter (a batch id). */
  batchFilter: string | null;
  /** Settings → Dev: moves "today" for the date presets. */
  timeOffsetDays: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useMcToast();
  const c = t.mailcrm.campaignDetail;
  const [campaign, setCampaign] = useState(initial);
  const [steps, setSteps] = useState(initialSteps);
  const [asking, setAsking] = useState<"start" | "pause" | "resume" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState(initialTab);
  const [leadFilter, setLeadFilter] = useState(initialLead);
  const [batchFilter, setBatchFilter] = useState(initialBatch);

  const refresh = useCallback(async () => {
    try {
      setCampaign(await mcFetch<Campaign>(`campaigns/${initial.id}`));
    } catch (e) {
      toast.err(errorMessage(e));
    }
  }, [initial.id, toast]);

  // A variant switched on or off from Analytics: the Sequences tab shows the new state too.
  const refreshSteps = useCallback(async () => {
    try {
      setSteps(await mcFetch<Step[]>(`campaigns/${initial.id}/steps`));
    } catch (e) {
      toast.err(errorMessage(e));
    }
  }, [initial.id, toast]);

  // The tab is kept in the URL without asking the server for the page again: Next.js follows
  // history.replaceState, so a reload or a copied link still opens this tab.
  const go = (next: CampaignTab, filter?: { lead?: string; batch?: string }) => {
    setTab(next);
    setLeadFilter(filter?.lead ?? null);
    setBatchFilter(filter?.batch ?? null);
    const qs = new URLSearchParams({ tab: next, ...(filter?.lead ? { lead: filter.lead } : {}), ...(filter?.batch ? { batch: filter.batch } : {}) });
    window.history.replaceState(null, "", `${pathname}?${qs}`);
  };

  async function confirm() {
    if (!asking) return;
    setBusy(true);
    try {
      if (asking === "delete") {
        await mcFetch(`campaigns/${campaign.id}`, { method: "DELETE" });
        toast.ok(format(t.mailcrm.campaigns.toasts.deleted, { name: campaign.name }));
        router.push("/mailcrm/campaigns");
        return;
      }
      // Start and Resume are the same change: unpaused, the campaign's leads are queued.
      setCampaign(await mcFetch<Campaign>(`campaigns/${campaign.id}`, { method: "PATCH", body: { paused: asking === "pause" } }));
      const done = { start: t.mailcrm.campaigns.toasts.started, pause: t.mailcrm.campaigns.toasts.paused, resume: t.mailcrm.campaigns.toasts.resumed }[asking];
      toast.ok(format(done, { name: campaign.name }));
      setAsking(null);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const state = campaignState(campaign);
  const fresh = notStarted(campaign);
  const confirmText = asking && t.mailcrm.campaigns.confirm[asking];
  const mailboxEmails = campaign.mailboxIds.map((id) => mailboxes.find((m) => m.id === id)?.email).filter(Boolean);

  return (
    <>
      <nav className="mc-crumbs" aria-label={t.mailcrm.campaigns.crumbs}>
        <Link href="/mailcrm/campaigns">{t.mailcrm.tabs.campaigns}</Link> / <span>{campaign.name}</span>
      </nav>

      <div className="mc-detail-head mc-campaign-head">
        <div>
          <h2 className="mc-campaign-title">
            {campaign.name} <span className={`badge ${STATE_BADGE[state]}`}>{stateLabel(state)}</span>
          </h2>
          <p className="mc-muted">
            {format(c.summary, {
              days: daysSummary(campaign.sendingDays),
              start: campaign.sendingHoursStart,
              end: campaign.sendingHoursEnd,
              zone: campaign.timezone ?? "UTC",
            })}
            {" · "}
            {mailboxEmails.length ? mailboxEmails.join(", ") : <span className="mc-warn-text">{c.noMailbox}</span>}
          </p>
        </div>
        <div className="mc-detail-actions">
          {fresh ? (
            // Nothing is queued or sent before Start; with no step there is nothing to send.
            <Button
              type="button"
              className="btn-primary btn-small"
              onClick={() => setAsking("start")}
              disabled={steps.length === 0}
              title={steps.length === 0 ? c.startNeedsStep : undefined}
            >
              <Icon name="play" size={14} /> {t.mailcrm.campaigns.actions.start}
            </Button>
          ) : (
            <Button type="button" className="btn-ghost btn-small" onClick={() => setAsking(campaign.paused ? "resume" : "pause")}>
              {campaign.paused ? t.mailcrm.campaigns.actions.resume : t.mailcrm.campaigns.actions.pause}
            </Button>
          )}
        </div>
      </div>

      {fresh ? (
        <div className="alert info">{steps.length === 0 ? c.notStartedNoStep : c.notStartedBanner}</div>
      ) : (
        campaign.paused && <div className="alert warn">{c.pausedBanner}</div>
      )}

      <nav className="tab-nav mc-subtabs" aria-label={c.tabsLabel}>
        {CAMPAIGN_TABS.map((x) => (
          <button
            key={x}
            type="button"
            className={`tab-link ${tab === x ? "active" : ""}`}
            aria-current={tab === x ? "page" : undefined}
            onClick={() => go(x)}
          >
            {c.tabs[x]}
            {x === "sequences" && ` (${steps.length})`}
            {x === "leads" && ` (${campaign.stats.enrolled})`}
          </button>
        ))}
      </nav>

      {tab === "analytics" && <CampaignAnalytics campaign={campaign} timeOffsetDays={timeOffsetDays} onStepsChanged={() => void refreshSteps()} />}
      {tab === "sequences" && (
        <SequenceEditor
          campaign={campaign}
          steps={steps}
          onSteps={(s) => {
            setSteps(s);
            void refresh();
          }}
          onCampaignChanged={() => void refresh()}
        />
      )}
      {tab === "leads" && (
        <CampaignLeads
          key={batchFilter ?? ""}
          campaign={campaign}
          steps={steps}
          batchFilter={batchFilter}
          onChanged={() => void refresh()}
          onShowQueue={(email) => go("queue", { lead: email })}
        />
      )}
      {tab === "batches" && (
        <CampaignBatches
          campaign={campaign}
          onShowLeads={(batch) => go("leads", { batch })}
          onShowSettings={() => go("settings")}
          onChanged={() => void refresh()}
        />
      )}
      {tab === "queue" && (
        <CampaignQueue campaign={campaign} leadFilter={leadFilter} onClearLead={() => go("queue")} onShowBatches={() => go("batches")} />
      )}
      {tab === "settings" && (
        <>
          <CampaignForm
            key={campaign.updatedAt}
            mode="edit"
            initial={campaignToInput(campaign)}
            mailboxes={mailboxes}
            campaignId={campaign.id}
            notStarted={fresh}
            onSaved={(next) => {
              setCampaign(next);
              toast.ok(t.mailcrm.campaignForm.saved);
            }}
          />
          <section className="section mc-danger-zone">
            <h3 className="mc-section-title">{c.danger.title}</h3>
            <p className="hint">{c.danger.body}</p>
            <button type="button" className="btn-danger btn-small" onClick={() => setAsking("delete")}>
              {t.mailcrm.campaigns.actions.delete}
            </button>
          </section>
        </>
      )}

      {asking && confirmText && (
        <McConfirm
          title={format(confirmText.title, { name: campaign.name })}
          body={confirmText.body}
          confirmLabel={confirmText.confirm}
          danger={asking === "delete"}
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={() => setAsking(null)}
        />
      )}
    </>
  );
}
