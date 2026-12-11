import { t, format, plural } from "@/i18n";
import type { HealthPayload } from "./types";

/**
 * MailCRM → Health: the checks built from GET /health (Quickly's SystemHealthContext buildChecks).
 * Shared by the Health page and the status dot on its tab, so both agree on the worst status.
 *
 * Quickly had eleven checks. Google and Microsoft OAuth do not apply (MailCRM sends through the
 * Zoho mailboxes in MAILCRM_MAILBOXES); custom tracking domains and Beacon relays went with those
 * features, and AI features and email verification with their settings (owner, 2026-12-11), which
 * leaves five. Changes from Quickly: Gmail push becomes "is IMAP set up", since replies are read
 * over IMAP; a mailbox that was never tested is not reported as a failed test; detached mailboxes,
 * IMAP sync errors and MAILCRM_TEST_TO are reported; "Fix it" opens the mailbox or the Settings
 * section itself (?mailbox=, ?section=).
 */

export type CheckStatus = "error" | "warning" | "ok" | "unknown";
export type Tone = "ok" | "warn" | "err" | "off" | "info";

export interface HealthIssue {
  level: "error" | "warning";
  text: string;
  fix?: string;
  action?: { label: string; href: string };
}

/** One line of a check's details: a mailbox, a feature, a setting. */
export interface HealthRow {
  key: string;
  label: string;
  sub?: string;
  badge?: { text: string; tone: Tone };
  error?: string;
}

export interface HealthCheck {
  id: string;
  label: string;
  icon: string;
  status: CheckStatus;
  issues: HealthIssue[];
  detail: string;
  rowsTitle?: string;
  rows: HealthRow[];
}

export const STATUS_RANK: Record<CheckStatus, number> = { error: 3, warning: 2, ok: 1, unknown: 0 };

// Settings → Mailbox (it was the Mailboxes page until 2026-12-11).
const mailboxHref = (id: string) => `/mailcrm/settings?section=mailbox&mailbox=${id}`;
const settingsHref = (section: string) => `/mailcrm/settings?section=${section}`;

function worse(a: CheckStatus, b: CheckStatus): CheckStatus {
  return STATUS_RANK[b] > STATUS_RANK[a] ? b : a;
}

/** The checks in Quickly's order; the page sorts them worst first. */
export function buildChecks(d: HealthPayload): HealthCheck[] {
  const h = t.mailcrm.health;
  const c = h.checks;
  const checks: HealthCheck[] = [];
  const live = d.mailboxes.filter((m) => !m.detached);
  const nameOf = (m: { displayName: string; email: string }) => m.displayName || m.email;

  // ---- Sending (SMTP) ----
  {
    const issues: HealthIssue[] = [];
    let status: CheckStatus = "ok";
    const accounts = d.smtp.accounts;
    if (accounts.length === 0) {
      status = "warning";
      issues.push({ level: "warning", text: c.smtp.none, fix: c.smtp.noneFix });
    }
    for (const a of accounts) {
      const name = nameOf(a);
      const open = { label: h.fixIt, href: mailboxHref(a.mailboxId) };
      if (a.health === "failing" || a.lastSendError) {
        status = "error";
        issues.push({
          level: "error",
          text: a.lastSendError ? format(c.smtp.failingWith, { name, error: a.lastSendError }) : format(c.smtp.failing, { name }),
          fix: c.smtp.failingFix,
          action: open,
        });
      } else if (a.health === "unknown") {
        status = worse(status, "warning");
        issues.push({ level: "warning", text: format(c.smtp.unverified, { name }), fix: c.smtp.unverifiedFix, action: { label: h.openMailbox, href: open.href } });
      } else if (a.lastTestOk === false) {
        status = worse(status, "warning");
        issues.push({
          level: "warning",
          text: a.lastTestError ? format(c.smtp.testFailedWith, { name, error: a.lastTestError }) : format(c.smtp.testFailed, { name }),
          fix: c.smtp.testFailedFix,
          action: open,
        });
      }
    }
    const healthy = accounts.filter((a) => a.health !== "failing" && a.health !== "unknown" && !a.lastSendError).length;
    const server = `${d.smtp.host}:${d.smtp.port}${d.smtp.ssl ? " (SSL)" : d.smtp.startTls ? " (STARTTLS)" : ""}`;
    checks.push({
      id: "smtp",
      label: c.smtp.label,
      icon: "send",
      status,
      issues,
      detail: accounts.length ? format(c.smtp.detail, { mailboxes: plural(accounts.length, h.mailboxOne, h.mailboxes), healthy }) : c.smtp.detailNone,
      rowsTitle: format(c.smtp.rowsTitle, { server }),
      rows: accounts.map((a) => {
        const failing = a.health === "failing" || !!a.lastSendError;
        const unknown = !failing && a.health === "unknown";
        return {
          key: a.mailboxId,
          label: nameOf(a),
          sub: [a.email !== nameOf(a) ? a.email : null, a.imapConfigured ? c.smtp.imapOn : c.smtp.imapOff].filter(Boolean).join(" · "),
          badge: failing ? { text: h.badges.failing, tone: "err" } : unknown ? { text: h.badges.notVerified, tone: "off" } : { text: h.badges.healthy, tone: "ok" },
          error: a.lastSendError || undefined,
        };
      }),
    });
  }

  // ---- Mailbox status ----
  {
    const issues: HealthIssue[] = [];
    let status: CheckStatus = "ok";
    for (const m of d.mailboxes) {
      const name = nameOf(m);
      if (m.detached) {
        status = worse(status, "warning");
        issues.push({ level: "warning", text: format(c.mailboxes.detached, { name }), fix: c.mailboxes.detachedFix, action: { label: h.openMailbox, href: mailboxHref(m.id) } });
      } else if (m.paused) {
        status = worse(status, "warning");
        issues.push({ level: "warning", text: format(c.mailboxes.paused, { name }), fix: c.mailboxes.pausedFix, action: { label: h.openMailbox, href: mailboxHref(m.id) } });
      }
    }
    checks.push({
      id: "mailboxes",
      label: c.mailboxes.label,
      icon: "mail",
      status,
      issues,
      detail: d.mailboxes.length
        ? format(c.mailboxes.detail, { mailboxes: plural(d.mailboxes.length, h.mailboxOne, h.mailboxes), active: live.filter((m) => !m.paused).length })
        : c.mailboxes.none,
      rows: d.mailboxes.map((m) => ({
        key: m.id,
        label: nameOf(m),
        sub: format(c.mailboxes.cap, { n: m.effectiveMaxPerDay }),
        badge: m.detached
          ? { text: h.badges.detached, tone: "err" }
          : m.paused
            ? { text: h.badges.paused, tone: "warn" }
            : { text: h.badges.active, tone: "ok" },
      })),
    });
  }

  // ---- Unibox and reply detection (IMAP) ----
  {
    const u = d.uniboxSync;
    const issues: HealthIssue[] = [];
    let status: CheckStatus = "ok";
    if (!u.imapConfigured) {
      status = "warning";
      issues.push({ level: "warning", text: c.unibox.noImap, fix: c.unibox.noImapFix });
    }
    for (const m of u.mailboxes) {
      if (m.lastError) {
        status = "error";
        issues.push({
          level: "error",
          text: format(c.unibox.failed, { email: m.email, error: m.lastError }),
          fix: c.unibox.failedFix,
          action: { label: h.fixIt, href: mailboxHref(m.mailboxId) },
        });
      }
    }
    if (u.initialListSyncInProgress) {
      status = worse(status, "warning");
      issues.push({ level: "warning", text: c.unibox.initial });
    }
    checks.push({
      id: "unibox",
      label: c.unibox.label,
      icon: "rotateCcw",
      status,
      issues,
      detail: u.imapConfigured ? format(c.unibox.detail, { n: u.syncIntervalMinutes }) : c.unibox.detailOff,
      rows: [
        {
          key: "interval",
          label: c.unibox.interval,
          badge: { text: format(c.unibox.everyMin, { n: u.syncIntervalMinutes }), tone: "info" },
        },
        ...u.mailboxes.map((m) => ({
          key: m.mailboxId,
          label: m.email,
          sub: m.lastSyncAt ? format(c.unibox.lastSync, { when: new Date(m.lastSyncAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) }) : c.unibox.neverSynced,
          badge: m.lastError
            ? { text: h.badges.failing, tone: "err" as Tone }
            : u.inflightMailboxIds.includes(m.mailboxId)
              ? { text: h.badges.syncing, tone: "info" as Tone }
              : m.initialSyncDone
                ? { text: h.badges.healthy, tone: "ok" as Tone }
                : { text: h.badges.firstSync, tone: "warn" as Tone },
        })),
      ],
    });
  }

  // ---- Active settings ----
  {
    const f = d.flags;
    const issues: HealthIssue[] = [];
    let status: CheckStatus = "ok";
    if (f.testMode) {
      status = "warning";
      // No Settings switch since the Dev tab went (2026-12-11): the banner over every MailCRM page turns it off.
      issues.push({ level: "warning", text: c.settings.testMode, fix: c.settings.testModeFix });
    }
    if (f.testTo) {
      status = "warning";
      issues.push({ level: "warning", text: format(c.settings.testTo, { to: f.testTo }), fix: c.settings.testToFix });
    }
    checks.push({
      id: "settings",
      label: c.settings.label,
      icon: "settings",
      status,
      issues,
      detail: f.testMode ? c.settings.detailTest : f.testTo ? c.settings.detailTestTo : c.settings.detailNormal,
      rows: [
        { key: "mode", label: c.settings.mode, badge: { text: f.mode === "production" ? c.settings.production : c.settings.development, tone: f.mode === "production" ? "ok" : "info" } },
        { key: "test", label: c.settings.testModeRow, badge: f.testMode ? { text: h.badges.on, tone: "warn" } : { text: h.badges.off, tone: "ok" } },
      ],
    });
  }

  // ---- Scheduling engine ----
  {
    const q = d.queue;
    const issues: HealthIssue[] = [];
    let status: CheckStatus = "ok";
    const open = { label: h.openSettings, href: settingsHref("queue-engine") };
    if (q.mode === "legacy") {
      status = "warning";
      issues.push({ level: "warning", text: c.engine.legacy, fix: c.engine.legacyFix, action: open });
    } else if (q.unresolvedIncidents > 0) {
      status = "warning";
      issues.push({ level: "warning", text: plural(q.unresolvedIncidents, c.engine.incidentsOne, c.engine.incidents), fix: c.engine.incidentsFix, action: open });
    }
    const jobs = d.durableJobs;
    checks.push({
      id: "engine",
      label: c.engine.label,
      icon: "clock",
      status,
      issues,
      detail: q.mode === "legacy" ? c.engine.detailLegacy : c.engine.detailV2,
      rows: [
        {
          key: "audit",
          label: c.engine.lastAudit,
          badge: q.lastAuditAt
            ? { text: new Date(q.lastAuditAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }), tone: "info" }
            : { text: h.badges.never, tone: "off" },
        },
        { key: "repairs", label: c.engine.repairs, badge: { text: String(q.repairs), tone: q.repairs ? "warn" : "ok" } },
        {
          key: "jobs",
          label: c.engine.jobs,
          sub: format(c.engine.jobsSub, { queued: jobs.queued, running: jobs.running }),
          badge: jobs.failedLastDay ? { text: format(c.engine.failedDay, { n: jobs.failedLastDay }), tone: "err" } : { text: h.badges.healthy, tone: "ok" },
        },
      ],
    });
  }

  return checks;
}

/** The worst status among the checks that are not muted (Quickly's computeOverall). */
export function overallStatus(checks: HealthCheck[], muted: ReadonlySet<string>): CheckStatus {
  return checks.reduce<CheckStatus>((w, c) => (muted.has(c.id) ? w : worse(w, c.status)), "ok");
}

export function issueCount(checks: HealthCheck[], muted: ReadonlySet<string>): number {
  return checks.reduce((n, c) => (muted.has(c.id) ? n : n + c.issues.length), 0);
}

/** Unmuted checks first, then the worst first (Quickly's order). */
export function sortChecks(checks: HealthCheck[], muted: ReadonlySet<string>): HealthCheck[] {
  return [...checks].sort((a, b) => {
    const am = muted.has(a.id);
    const bm = muted.has(b.id);
    if (am !== bm) return am ? 1 : -1;
    return STATUS_RANK[b.status] - STATUS_RANK[a.status];
  });
}
