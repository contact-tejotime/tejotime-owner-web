"use client";

import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import { t, format, plural } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { mcFetch, errorMessage } from "./mc-api";
import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";
import { useInBrowser, useVisibleInterval, timeAgo, dateTime } from "./hooks";
import { buildChecks, issueCount, overallStatus, sortChecks, type CheckStatus, type HealthCheck, type Tone } from "./health-checks";
import { useHealthMutes } from "./health-mutes";
import type { HealthPayload } from "./types";

const AUTO_REFRESH_MS = 5 * 60_000;

const TONE_BADGE: Record<Tone, string> = {
  ok: "badge-active",
  warn: "badge-amber",
  err: "badge-red",
  off: "badge-inactive",
  info: "badge-blue",
};

const STATUS_BADGE: Record<CheckStatus, string> = {
  error: "badge-red",
  warning: "badge-amber",
  ok: "badge-active",
  unknown: "badge-inactive",
};

const STATUS_ICON: Record<CheckStatus, string> = {
  error: "xCircle",
  warning: "alertTriangle",
  ok: "checkCircle",
  unknown: "info",
};

/**
 * MailCRM → Health (Quickly's System Health): one card per check with what is wrong, how to fix it
 * and a link to the place to fix it; an overall banner from the worst check that is not muted.
 * Refreshes every five minutes while the tab is visible, and on Refresh (which skips the server's
 * 15-second cache).
 */
export default function HealthView({ initial }: { initial: HealthPayload }) {
  // The checks show times in the browser's zone, and the mutes live in this browser.
  const inBrowser = useInBrowser();
  if (!inBrowser) return <HealthSkeleton />;
  return <HealthBody initial={initial} />;
}

export function HealthSkeleton() {
  return (
    <>
      <Skeleton height={20} width="45%" radius={6} style={{ marginBottom: 14 }} />
      <Skeleton height={84} radius={12} style={{ marginBottom: 16 }} />
      <div className="mc-health-grid">
        {Array.from({ length: 6 }).map((_, i) => (
          <CardSkeleton key={i} lines={3} />
        ))}
      </div>
    </>
  );
}

function HealthBody({ initial }: { initial: HealthPayload }) {
  const h = t.mailcrm.health;
  const { muted, toggle, unmuteAll } = useHealthMutes();
  const [data, setData] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const load = useCallback((refresh: boolean) => {
    setLoading(true);
    return mcFetch<HealthPayload>("health", { query: refresh ? { refresh: true } : undefined })
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, []);

  useVisibleInterval(() => void load(false), AUTO_REFRESH_MS);
  // "Checked 3m ago" moves on by itself.
  useVisibleInterval(() => setTick((n) => n + 1), 30_000);

  const checks = useMemo(() => buildChecks(data), [data]);
  const overall = overallStatus(checks, muted);
  const issues = issueCount(checks, muted);
  const sorted = sortChecks(checks, muted);
  const mutedCount = checks.filter((c) => muted.has(c.id)).length;
  const hero = h.overall[overall];

  return (
    <div className="mc-health">
      <div className="mc-row-between">
        <p className="hint">{h.intro}</p>
        {mutedCount > 0 && (
          <button type="button" className="btn-ghost btn-small" onClick={unmuteAll}>
            {format(h.unmuteAll, { n: mutedCount })}
          </button>
        )}
      </div>

      {error && <div className="alert err">{format(h.fetchFailed, { message: error })}</div>}

      <section className={`mc-health-hero is-${overall}`} aria-live="polite">
        <span className={`mc-health-dot is-${overall}`} aria-hidden="true" />
        <div className="mc-health-hero-text">
          <h2>{hero.headline}</h2>
          <p>{overall === "ok" ? hero.sub : `${plural(issues, h.issuesOne, h.issues)} · ${hero.sub}`}</p>
        </div>
        <div className="mc-health-hero-end">
          <span className="mc-muted mc-health-checked" title={dateTime(data.checkedAt)}>
            <Icon name="clock" size={13} /> {format(h.checked, { ago: timeAgo(data.checkedAt) })}
          </span>
          <Button type="button" className="btn-ghost btn-small" loading={loading} onClick={() => void load(true)}>
            <Icon name="rotateCcw" size={14} /> {loading ? h.checking : h.refresh}
          </Button>
        </div>
      </section>

      <div className="mc-health-grid">
        {sorted.map((c) => (
          <CheckCard key={c.id} check={c} muted={muted.has(c.id)} onToggleMute={() => toggle(c.id)} />
        ))}
      </div>

      <p className="hint mc-health-foot">
        {h.footer} {format(h.version, { version: data.version })}
      </p>
    </div>
  );
}

function CheckCard({ check, muted, onToggleMute }: { check: HealthCheck; muted: boolean; onToggleMute: () => void }) {
  const h = t.mailcrm.health;
  const shown: CheckStatus = muted ? "ok" : check.status;
  return (
    <section className={`mc-health-card is-${shown} ${muted ? "is-muted" : ""}`} aria-labelledby={`mc-health-${check.id}`}>
      <header className="mc-health-card-head">
        <span className="mc-health-card-icon" aria-hidden="true">
          <Icon name={check.icon} size={18} />
        </span>
        <h3 id={`mc-health-${check.id}`}>{check.label}</h3>
        <span className={`badge ${muted ? "badge-inactive" : STATUS_BADGE[check.status]}`}>{muted ? h.status.muted : h.status[check.status]}</span>
        <button
          type="button"
          className="mc-icon-btn"
          aria-pressed={muted}
          title={muted ? h.unmute : h.mute}
          aria-label={format(muted ? h.unmuteOne : h.muteOne, { name: check.label })}
          onClick={onToggleMute}
        >
          <Icon name={muted ? "bell" : "bellOff"} size={15} />
        </button>
      </header>
      <div className="mc-health-card-body">
        <p className="mc-muted">{check.detail}</p>
        {check.issues.length > 0 && !muted ? (
          <ul className="mc-health-issues">
            {check.issues.map((i, n) => (
              <li key={n} className={`is-${i.level}`}>
                <div className="mc-health-issue">
                  <Icon name={i.level === "error" ? "xCircle" : "alertTriangle"} size={14} />
                  <span>{i.text}</span>
                </div>
                {(i.fix || i.action) && (
                  <div className="mc-health-fix">
                    {i.fix && <span>{i.fix}</span>}
                    {i.action && (
                      <Link href={i.action.href} className="mc-fix-link">
                        {i.action.label} <Icon name="chevronRight" size={12} />
                      </Link>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : check.status === "ok" || muted ? (
          <p className="mc-health-clear">
            <Icon name={STATUS_ICON.ok} size={14} /> {muted ? h.mutedNote : h.noIssues}
          </p>
        ) : null}
        {check.rows.length > 0 && (
          <div className="mc-health-rows">
            {check.rowsTitle && <p className="mc-health-rows-title">{check.rowsTitle}</p>}
            {check.rows.map((r) => (
              <div key={r.key} className="mc-health-row">
                <div className="mc-health-row-main">
                  <span className="mc-truncate">{r.label}</span>
                  {r.badge && <span className={`badge ${TONE_BADGE[r.badge.tone]}`}>{r.badge.text}</span>}
                </div>
                {r.sub && <span className="mc-muted mc-health-row-sub">{r.sub}</span>}
                {r.error && <span className="mc-err-text mc-health-row-sub mc-truncate" title={r.error}>{r.error}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
