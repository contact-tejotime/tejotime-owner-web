"use client";

import { useState } from "react";
import Link from "next/link";
import { t, format } from "@/i18n";
import { dateTime, useInBrowser } from "./hooks";
import { enrollmentBadge, interestBadge, providerBadge, verifyBadge, verifyLabel } from "./campaign-utils";
import type { Interaction, LeadDetail } from "./types";

/**
 * MailCRM → one lead (docs/mailcrm.md §Leads): the campaigns it is in, its custom fields, and
 * every email between it and the mailboxes, newest last. A row opens to its details; mail the
 * Unibox has links to the conversation there.
 */
export default function LeadDetailView({ lead }: { lead: LeadDetail }) {
  const d = t.mailcrm.lead;
  const inBrowser = useInBrowser();
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const custom = Object.entries(lead.customData ?? {});
  const when = (iso: string | null | undefined) => (inBrowser ? dateTime(iso) : "");

  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <div className="mc-lead-page">
      <nav className="mc-crumbs" aria-label={t.mailcrm.campaigns.crumbs}>
        <Link href="/mailcrm/leads">{t.mailcrm.tabs.leads}</Link> / <span className="mc-mono">#{lead.id}</span>
      </nav>

      <div className="mc-detail-head">
        <div>
          <h2 className="mc-campaign-title">{lead.name || lead.email}</h2>
          <p className="mc-mono mc-muted">{lead.email}</p>
        </div>
      </div>

      <div className="mc-badges mc-lead-chips">
        {lead.verificationStatus && <span className={`badge ${verifyBadge(lead.verificationStatus)}`}>{verifyLabel(lead.verificationStatus)}</span>}
        {lead.provider && (
          <span className={`badge ${providerBadge(lead.provider)}`} title={d.providerHint}>
            {lead.provider}
          </span>
        )}
        <span className="mc-muted mc-small">{format(d.added, { when: when(lead.createdAt) })}</span>
      </div>

      <section className="section">
        <h2>{d.campaigns}</h2>
        {lead.campaigns.length ? (
          <ul className="mc-lead-campaigns">
            {lead.campaigns.map((c) => (
              <li key={c.campaignId}>
                <div>
                  <Link href={`/mailcrm/campaigns/${c.campaignId}?tab=leads`} className="btn-link">
                    {c.campaignName}
                  </Link>
                  <span className="mc-mono mc-muted mc-small"> {c.campaignPublicId}</span>
                </div>
                <div className="mc-badges">
                  <span className={`badge ${enrollmentBadge(c.status)}`}>{(t.mailcrm.leadStatus as Record<string, string>)[c.status] ?? c.status}</span>
                  {c.interest && <span className={`badge ${interestBadge(c.interest)}`}>{t.mailcrm.leadInterest[c.interest]}</span>}
                  <span className="mc-small mc-muted">
                    {format(d.engagement, { opened: yesNo(c.opened), clicked: yesNo(c.clicked), replied: yesNo(c.replied) })}
                  </span>
                  {c.sendingPaused && <span className="badge badge-amber">{c.pausedByMailbox ? d.pausedByMailbox : d.paused}</span>}
                </div>
                <div className="mc-small mc-muted">
                  {format(d.enrolled, { when: when(c.enrolledAt) })}
                  {c.fromMailboxEmail && ` · ${format(d.sentFrom, { email: c.fromMailboxEmail })}`}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty-note">{d.noCampaigns}</p>
        )}
      </section>

      <section className="section">
        <h2>{d.customData}</h2>
        {custom.length ? (
          <table className="mc-kv-table">
            <tbody>
              {custom.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row">{k}</th>
                  <td className="mc-mono">{typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="empty-note">{d.noCustom}</p>
        )}
      </section>

      <section className="section">
        <h2>{d.interactions}</h2>
        <p className="hint">{d.interactionsHint}</p>
        {lead.interactions.length ? (
          <ul className="mc-timeline">
            {lead.interactions.map((row, i) => {
              const expanded = open.has(i);
              const href = row.uniboxThreadId ? `/mailcrm/unibox?thread=${encodeURIComponent(row.uniboxThreadId)}` : null;
              return (
                <li key={`${row.at}-${row.kind}-${i}`} className={`mc-timeline-item ${row.direction}`}>
                  <div className="mc-timeline-row">
                    <button type="button" className="mc-timeline-toggle" aria-expanded={expanded} onClick={() => toggle(i)}>
                      <span className={`mc-chevron ${expanded ? "open" : ""}`} aria-hidden="true">
                        ›
                      </span>
                      <span className="mc-timeline-text">
                        <span className="mc-timeline-title">
                          <b>{interactionLabel(row)}</b>
                          {row.subject && <span className="mc-timeline-subject">{row.subject}</span>}
                        </span>
                        <span className="mc-small mc-muted">
                          {row.campaignName ? `${row.campaignName}${row.stepPosition ? ` · ${format(d.step, { n: row.stepPosition })}` : ""} · ` : ""}
                          {when(row.at)}
                        </span>
                      </span>
                    </button>
                    {href && (
                      <Link href={href} className="btn-link mc-small mc-nowrap">
                        {d.uniboxShort}
                      </Link>
                    )}
                  </div>
                  {expanded && (
                    <div className="mc-timeline-detail">
                      <dl>
                        <div>
                          <dt>{d.channel}</dt>
                          <dd>{row.channel === "mailbox" ? d.channelMailbox : d.channelMailcrm}</dd>
                        </div>
                        <div>
                          <dt>{d.campaign}</dt>
                          <dd>{row.campaignName || "—"}</dd>
                        </div>
                        <div>
                          <dt>{d.when}</dt>
                          <dd>{when(row.at)}</dd>
                        </div>
                        <div>
                          <dt>{d.message}</dt>
                          <dd className="mc-mono" title={row.messageId ?? undefined}>
                            {row.messageId || "—"}
                          </dd>
                        </div>
                      </dl>
                      {row.snippet && <p className="mc-timeline-snippet">{row.snippet}</p>}
                      {href && (
                        <Link href={href} className="btn-link mc-small">
                          {d.openInUnibox}
                        </Link>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="empty-note">{d.noInteractions}</p>
        )}
      </section>
    </div>
  );
}

function yesNo(b: boolean): string {
  return b ? t.mailcrm.lead.yes : t.mailcrm.lead.no;
}

/** Quickly's labels: a mailbox's own email to the lead, a reply mark, a campaign send, or mail received. */
function interactionLabel(row: Interaction): string {
  const d = t.mailcrm.lead;
  if (row.kind === "sent_external") return d.kindSentExternal;
  if (row.kind === "reply_marker") return d.kindReply;
  return row.direction === "outbound" ? d.kindSent : d.kindReceived;
}
