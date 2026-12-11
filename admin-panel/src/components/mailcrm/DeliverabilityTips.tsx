"use client";

import { useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";

type TagId = keyof typeof t.mailcrm.tips.tags;

const TAG_CLASS: Record<TagId, string> = {
  required: "badge-red",
  critical: "badge-red",
  recommended: "badge-amber",
  tip: "badge-active",
};

/**
 * MailCRM → Deliverability tips (Quickly's page): four topics, seventeen numbered rules that open
 * one at a time like an accordion, and a quick-reference table of safe and danger zones. The
 * numbering runs across the topics, so rule 12 is rule 12 whichever topic is open.
 */
export default function DeliverabilityTips() {
  const tp = t.mailcrm.tips;
  const [topic, setTopic] = useState(tp.sections[0].id);
  const [openRule, setOpenRule] = useState<string | null>(null);

  const firstNumber: Record<string, number> = {};
  let n = 0;
  for (const s of tp.sections) {
    firstNumber[s.id] = n;
    n += s.rules.length;
  }
  const section = tp.sections.find((s) => s.id === topic) ?? tp.sections[0];

  return (
    <>
      <section className="section">
        <h2 className="mc-section-title">{tp.title}</h2>
        <p className="hint">{tp.intro}</p>
        <div className="chip-row mc-tips-topics" role="tablist" aria-label={tp.sectionsLabel}>
          {tp.sections.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={s.id === topic}
              aria-controls="mc-tips-panel"
              className={`pill-choice ${s.id === topic ? "selected" : ""}`}
              onClick={() => {
                setTopic(s.id);
                setOpenRule(null);
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
        <ol className="mc-tips" id="mc-tips-panel" role="tabpanel" start={firstNumber[section.id] + 1}>
          {section.rules.map((r, k) => {
            const num = firstNumber[section.id] + k + 1;
            const key = `${section.id}-${k}`;
            const isOpen = openRule === key;
            const tag = r.tag as TagId | "";
            return (
              <li key={key} className={`mc-tip ${isOpen ? "is-open" : ""}`}>
                <button
                  type="button"
                  className="mc-tip-head"
                  aria-expanded={isOpen}
                  aria-controls={`mc-tip-${key}`}
                  onClick={() => setOpenRule(isOpen ? null : key)}
                >
                  <span className="mc-tip-n" aria-label={format(tp.rule, { n: num })}>
                    {String(num).padStart(2, "0")}
                  </span>
                  <span className="mc-tip-title">{r.title}</span>
                  {tag && <span className={`badge ${TAG_CLASS[tag]}`}>{tp.tags[tag]}</span>}
                  <span className="mc-tip-chevron" aria-hidden="true">
                    ▾
                  </span>
                </button>
                <div id={`mc-tip-${key}`} className="mc-tip-body" hidden={!isOpen}>
                  {r.body}
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      <section className="section">
        <h2 className="mc-section-title">{tp.reference}</h2>
        <div className="table-wrap">
          <table className="store-table mc-tips-ref">
            <thead>
              <tr>
                <th>{tp.cols.metric}</th>
                <th>{tp.cols.safe}</th>
                <th>{tp.cols.danger}</th>
              </tr>
            </thead>
            <tbody>
              {tp.metrics.map((m) => (
                <tr key={m.label}>
                  <td className="mc-strong">{m.label}</td>
                  <td className="mc-tips-safe">
                    <Icon name="check" size={13} /> {m.safe}
                  </td>
                  <td className="mc-tips-danger">
                    <Icon name="x" size={13} /> {m.danger}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
