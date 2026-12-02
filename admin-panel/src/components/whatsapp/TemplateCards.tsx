import type { WhatsAppTemplate } from "@/lib/types";
import { t, format } from "@/i18n";
import PhonePreview from "./PhonePreview";

/** The read-only Templates tab: one card per template in backend/src/config/whatsapp-templates.ts. */
export default function TemplateCards({ templates }: { templates: WhatsAppTemplate[] }) {
  if (templates.length === 0) return <div className="dashed-note">{t.whatsapp.noTemplates}</div>;
  return (
    <>
      <p className="hint" style={{ marginTop: 0 }}>
        {t.whatsapp.templatesHint}
      </p>
      <div className="wa-template-grid">
        {templates.map((tpl) => (
          <article key={tpl.name} className="section wa-template-card">
            <h2>{tpl.label}</h2>
            <div className="wa-meta">
              <span className="wa-muted">{t.whatsapp.metaName}</span> <code className="wa-code">{tpl.name}</code>
            </div>
            <div className="wa-meta">
              <span className="badge badge-vip">{t.whatsapp.lang[tpl.language] ?? tpl.language}</span>
              <span className={`badge ${tpl.category === "marketing" ? "badge-amber" : "badge-active"}`}>
                {t.whatsapp.cat[tpl.category] ?? tpl.category}
              </span>
              <span className="wa-muted">{format(t.whatsapp.rate, { rate: tpl.rateInr })}</span>
            </div>
            {tpl.variables.length > 0 && (
              <div>
                <div className="wa-muted" style={{ marginBottom: 4 }}>
                  {t.whatsapp.variables}
                </div>
                <ul className="wa-vars">
                  {tpl.variables.map((v, i) => (
                    <li key={i}>
                      {format(t.whatsapp.variableLine, {
                        n: `{{${i + 1}}}`,
                        field: fieldLabel(v),
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <PhonePreview preview={tpl.preview} caption={t.whatsapp.previewSample} />
          </article>
        ))}
      </div>
    </>
  );
}

/** "store.pageUrl" → "Store page link", "send.date" → "Date it is sent". */
export function fieldLabel(source: string): string {
  const key = source.replace(/^(store|send)\./, "") as keyof typeof t.whatsapp.fields;
  return t.whatsapp.fields[key] ?? source;
}
