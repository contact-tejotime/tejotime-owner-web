"use client";

import { t, format } from "@/i18n";
import McModal from "./McModal";
import type { QueueValidation } from "./types";

/**
 * The result of Schedule → Validate queue (POST /schedule/validate-queue): what was checked, the
 * problems by campaign or mailbox, each mailbox's planned load against its capacity, and what passed.
 */
export default function QueueCheck({ result, onClose }: { result: QueueValidation; onClose: () => void }) {
  const s = t.mailcrm.schedule.validate;
  const errors = result.issues.filter((i) => i.severity === "ERROR").length;
  const warnings = result.issues.length - errors;
  const mailboxes = Object.entries(result.mailboxStats);
  const used = result.totalCapacity - result.totalEmptySlots;

  return (
    <McModal title={s.title} onClose={onClose} size="lg">
      <p className="hint">{s.intro}</p>
      <div className="mc-check-summary">
        <span>{format(s.summary, { slots: result.totalSlotsChecked, leads: result.totalLeadsChecked })}</span>
        {result.issues.length === 0 ? (
          <span className="badge badge-active">{s.noIssues}</span>
        ) : (
          <>
            {errors > 0 && <span className="badge badge-red">{format(s.errors, { n: errors })}</span>}
            {warnings > 0 && <span className="badge badge-amber">{format(s.warnings, { n: warnings })}</span>}
          </>
        )}
        {result.totalCapacity > 0 && (
          <span className="mc-muted">
            {s.capacity}: {format(s.capacityValue, { used, capacity: result.totalCapacity, empty: result.totalEmptySlots })}
          </span>
        )}
      </div>
      {result.truncated && <div className="alert warn">{s.truncated}</div>}

      {result.issues.length > 0 && (
        <>
          <h4 className="mc-subhead">{s.issuesTitle}</h4>
          <div className="table-wrap">
            <table className="store-table">
              <thead>
                <tr>
                  <th>{s.cols.check}</th>
                  <th>{s.cols.severity}</th>
                  <th>{s.cols.subject}</th>
                  <th>{s.cols.campaign}</th>
                  <th>{s.cols.details}</th>
                </tr>
              </thead>
              <tbody>
                {result.issues.map((i, n) => (
                  <tr key={n}>
                    <td className="mc-nowrap">{i.checkName}</td>
                    <td>
                      <span className={`badge ${i.severity === "ERROR" ? "badge-red" : "badge-amber"}`}>{s.severity[i.severity]}</span>
                    </td>
                    <td>{i.leadEmail}</td>
                    <td>{i.campaignName}</td>
                    <td>{i.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {mailboxes.length > 0 && (
        <>
          <h4 className="mc-subhead">{s.mailboxesTitle}</h4>
          <div className="table-wrap">
            <table className="store-table">
              <thead>
                <tr>
                  <th>{s.cols.mailbox}</th>
                  <th className="num">{s.cols.days}</th>
                  <th className="num">{s.cols.used}</th>
                  <th className="num">{s.cols.free}</th>
                  <th className="num">{s.cols.perDay}</th>
                </tr>
              </thead>
              <tbody>
                {mailboxes.map(([email, m]) => (
                  <tr key={email}>
                    <td>{email}</td>
                    <td className="num">{m.days}</td>
                    <td className="num">
                      {m.used} / {m.capacity}
                    </td>
                    <td className="num">{m.empty}</td>
                    <td className="num">
                      {m.maxPerDay}
                      {m.rampUpEnabled && <span className="mc-muted"> ({s.warmup})</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {result.passes.length > 0 && (
        <>
          <h4 className="mc-subhead">{s.passesTitle}</h4>
          <ul className="mc-check-passes">
            {result.passes.map((p, n) => (
              <li key={n}>
                <b>{p.checkName}</b> · {p.subject}: {p.details}
              </li>
            ))}
          </ul>
        </>
      )}
    </McModal>
  );
}
