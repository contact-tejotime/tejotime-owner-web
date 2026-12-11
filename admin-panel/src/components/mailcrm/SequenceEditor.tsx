"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage, McError } from "./mc-api";
import { useMcToast } from "./McToast";
import { copyText } from "./hooks";
import McModal from "./McModal";
import McConfirm from "./McConfirm";
import RichTextEditor from "./RichTextEditor";
import PreviewDialog, { type PreviewLead, type PreviewOverrides } from "./PreviewDialog";
import PersonalizedSection from "./PersonalizedSection";
import { looksLikeHtml, previewDocument, stepLabel } from "./campaign-utils";
import type { Campaign, CampaignLeadPage, Step, StepInput, Variant } from "./types";

type Editing = { kind: "new" } | { kind: "edit"; step: Step } | null;
type VariantEditing = { step: Step; variant: Variant | null } | null;
type Previewing = { step: Step; variantId?: string | null; overrides?: PreviewOverrides | null } | null;
type Deleting = { kind: "step"; step: Step } | { kind: "variant"; step: Step; variant: Variant } | null;

/** "Day 1", "Day 4": when each step goes out, counting the waits (in sending days) before it. */
function dayOffsets(steps: Step[]): number[] {
  const out: number[] = [];
  steps.forEach((s, i) => out.push(i === 0 ? 1 : out[i - 1] + s.waitDays));
  return out;
}

function snippet(body: string, n = 80): string {
  const text = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

/**
 * The Sequences tab: the steps as a timeline, one step's content and variants beside it, and the
 * step form. A follow-up with an empty subject replies in the first email's thread. A
 * personalized step is written per lead; its fallback goes to leads without their own.
 */
export default function SequenceEditor({
  campaign,
  steps,
  onSteps,
  onCampaignChanged,
}: {
  campaign: Campaign;
  steps: Step[];
  onSteps: (steps: Step[]) => void;
  onCampaignChanged: () => void;
}) {
  const s = t.mailcrm.sequences;
  const toast = useMcToast();
  const [selectedId, setSelectedId] = useState<string | null>(steps[0]?.id ?? null);
  const [editing, setEditing] = useState<Editing>(steps.length === 0 ? { kind: "new" } : null);
  const [variantEditing, setVariantEditing] = useState<VariantEditing>(null);
  const [previewing, setPreviewing] = useState<Previewing>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const [busy, setBusy] = useState(false);
  const [leads, setLeads] = useState<PreviewLead[]>([]);
  const [customKeys, setCustomKeys] = useState<string[]>([]);
  // The open form reports whether it has unsaved edits, so leaving it can ask first.
  const dirtyRef = useRef(false);
  const [leaveTo, setLeaveTo] = useState<(() => void) | null>(null);

  const selected = steps.find((x) => x.id === selectedId) ?? steps[0] ?? null;
  const days = useMemo(() => dayOffsets(steps), [steps]);

  // A sample of the campaign's leads: whom a preview can be "as", and which custom fields exist.
  useEffect(() => {
    let live = true;
    mcFetch<CampaignLeadPage>(`campaigns/${campaign.id}/leads/page`, { query: { page: 1, pageSize: 100 } })
      .then((p) => {
        if (!live) return;
        setLeads(p.items.map((l) => ({ leadId: l.leadId, email: l.email, name: l.name })));
        const keys = new Set<string>();
        p.items.forEach((l) => Object.keys(l.customData ?? {}).forEach((k) => keys.add(k)));
        setCustomKeys([...keys].sort());
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [campaign.id]);

  const reload = useCallback(async () => {
    const next = await mcFetch<Step[]>(`campaigns/${campaign.id}/steps`);
    onSteps(next);
    return next;
  }, [campaign.id, onSteps]);

  /** Run `action`, asking first if the open form has unsaved edits. */
  const leave = (action: () => void) => {
    if (editing && dirtyRef.current) setLeaveTo(() => action);
    else action();
  };

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    try {
      if (deleting.kind === "step") {
        await mcFetch(`campaigns/${campaign.id}/steps/${deleting.step.id}`, { method: "DELETE" });
        toast.ok(format(s.toasts.stepDeleted, { step: stepLabel(deleting.step.position) }));
        const next = await reload();
        setSelectedId(next[0]?.id ?? null);
        if (next.length === 0) setEditing({ kind: "new" });
      } else {
        await mcFetch(`campaigns/${campaign.id}/steps/${deleting.step.id}/variants/${deleting.variant.id}`, { method: "DELETE" });
        toast.ok(s.toasts.variantDeleted);
        await reload();
      }
      setDeleting(null);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleVariant(step: Step, v: Variant) {
    try {
      await mcFetch(`campaigns/${campaign.id}/steps/${step.id}/variants/${v.id}`, { method: "PATCH", body: { enabled: !v.enabled } });
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    }
  }

  return (
    <div className="mc-seq">
      <aside className="mc-seq-timeline" aria-label={s.timeline}>
        {steps.length === 0 && <p className="hint">{s.empty}</p>}
        {steps.map((step, i) => (
          <div key={step.id}>
            {i > 0 && (
              <div className="mc-seq-wait">
                <Icon name="clock" size={12} /> {plural(step.waitDays, s.waitOne, s.wait)}
              </div>
            )}
            <button
              type="button"
              className={`mc-seq-card ${selected?.id === step.id && editing?.kind !== "new" ? "selected" : ""}`}
              onClick={() =>
                leave(() => {
                  setSelectedId(step.id);
                  setEditing(null);
                })
              }
            >
              <span className="mc-seq-card-top">
                <b>{stepLabel(step.position)}</b>
                <span className="mc-muted">{format(s.day, { n: days[i] })}</span>
              </span>
              <span className="mc-seq-card-subject">{cardSubject(step)}</span>
              <span className="mc-badges">
                {(step.isHtml ?? looksLikeHtml(step.body || step.fallbackBody || "")) && <span className="badge badge-inactive">HTML</span>}
                {step.sequenceType === "personalized" && <span className="badge badge-purple">{s.personalized}</span>}
                {step.variants.length > 0 && <span className="badge badge-inactive">{plural(step.variants.length, s.variantsOne, s.variants)}</span>}
              </span>
            </button>
          </div>
        ))}
        <button
          type="button"
          className={`btn-ghost btn-small mc-seq-add ${editing?.kind === "new" ? "active" : ""}`}
          onClick={() => leave(() => setEditing({ kind: "new" }))}
        >
          <Icon name="plus" size={14} /> {s.addStep}
        </button>
      </aside>

      <div className="mc-seq-main">
        {editing ? (
          <StepForm
            key={editing.kind === "edit" ? editing.step.id : "new"}
            campaign={campaign}
            step={editing.kind === "edit" ? editing.step : null}
            position={editing.kind === "edit" ? editing.step.position : steps.length}
            customKeys={customKeys}
            onDirty={(d) => (dirtyRef.current = d)}
            onPreview={(overrides) => editing.kind === "edit" && setPreviewing({ step: editing.step, overrides })}
            onCancel={() =>
              leave(() => {
                dirtyRef.current = false;
                setEditing(steps.length === 0 ? { kind: "new" } : null);
              })
            }
            onSaved={async (saved) => {
              dirtyRef.current = false;
              await reload();
              setSelectedId(saved.id);
              setEditing(null);
              onCampaignChanged();
            }}
          />
        ) : (
          selected && (
            <StepView
              campaign={campaign}
              step={selected}
              day={days[steps.indexOf(selected)]}
              leadsCount={campaign.stats.enrolled}
              onEdit={() => setEditing({ kind: "edit", step: selected })}
              onDelete={() => setDeleting({ kind: "step", step: selected })}
              onPreview={(variantId) => setPreviewing({ step: selected, variantId })}
              onAddVariant={() => setVariantEditing({ step: selected, variant: null })}
              onEditVariant={(v) => setVariantEditing({ step: selected, variant: v })}
              onDeleteVariant={(v) => setDeleting({ kind: "variant", step: selected, variant: v })}
              onToggleVariant={(v) => void toggleVariant(selected, v)}
              onPersonalizedChanged={onCampaignChanged}
              personalizedSteps={steps.filter((x) => x.sequenceType === "personalized")}
            />
          )
        )}
      </div>

      {variantEditing && (
        <VariantForm
          campaign={campaign}
          step={variantEditing.step}
          variant={variantEditing.variant}
          customKeys={customKeys}
          onClose={() => setVariantEditing(null)}
          onSaved={async () => {
            setVariantEditing(null);
            await reload();
          }}
        />
      )}

      {previewing && (
        <PreviewDialog
          campaignId={campaign.id}
          stepId={previewing.step.id}
          stepPosition={previewing.step.position}
          variantId={previewing.variantId ?? null}
          overrides={previewing.overrides ?? null}
          leads={leads}
          onClose={() => setPreviewing(null)}
        />
      )}

      {deleting && (
        <McConfirm
          title={deleting.kind === "step" ? format(s.deleteStep.title, { step: stepLabel(deleting.step.position) }) : s.deleteVariant.title}
          body={deleting.kind === "step" ? s.deleteStep.body : format(s.deleteVariant.body, { label: deleting.variant.label || s.untitled })}
          confirmLabel={t.mailcrm.campaigns.actions.delete}
          danger
          busy={busy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        />
      )}

      {leaveTo && (
        <McConfirm
          title={t.mailcrm.common.unsavedTitle}
          body={t.mailcrm.common.unsavedBody}
          confirmLabel={t.mailcrm.common.discard}
          danger
          onConfirm={() => {
            dirtyRef.current = false;
            const go = leaveTo;
            setLeaveTo(null);
            go();
          }}
          onCancel={() => setLeaveTo(null)}
        />
      )}
    </div>
  );
}

function cardSubject(step: Step): string {
  const s = t.mailcrm.sequences;
  if (step.sequenceType === "personalized") {
    return step.fallbackSubject ? format(s.fallbackLabel, { subject: step.fallbackSubject }) : s.customPerLead;
  }
  if (!step.subject && step.position > 0) return s.replyInThread;
  return step.subject || s.noSubject;
}

function StepView({
  campaign,
  step,
  day,
  leadsCount,
  personalizedSteps,
  onEdit,
  onDelete,
  onPreview,
  onAddVariant,
  onEditVariant,
  onDeleteVariant,
  onToggleVariant,
  onPersonalizedChanged,
}: {
  campaign: Campaign;
  step: Step;
  day: number;
  leadsCount: number;
  personalizedSteps: Step[];
  onEdit: () => void;
  onDelete: () => void;
  onPreview: (variantId?: string | null) => void;
  onAddVariant: () => void;
  onEditVariant: (v: Variant) => void;
  onDeleteVariant: (v: Variant) => void;
  onToggleVariant: (v: Variant) => void;
  onPersonalizedChanged: () => void;
}) {
  const s = t.mailcrm.sequences;
  const personalized = step.sequenceType === "personalized";
  const subject = personalized ? step.fallbackSubject : step.subject;
  const body = (personalized ? step.fallbackBody : step.body) ?? "";
  const isHtml = step.isHtml ?? looksLikeHtml(body);

  return (
    <section className="section mc-step-view">
      <div className="mc-detail-head">
        <div>
          <h3 className="mc-panel-title">
            {stepLabel(step.position)} <span className="mc-muted">· {format(s.day, { n: day })}</span>
          </h3>
          {personalized && <p className="hint">{s.personalizedHint}</p>}
        </div>
        <div className="mc-detail-actions">
          <button type="button" className="btn-ghost btn-small" onClick={() => onPreview(null)} disabled={!body && !personalized}>
            <Icon name="eye" size={14} /> {s.preview}
          </button>
          <button type="button" className="btn-ghost btn-small" onClick={onEdit}>
            <Icon name="edit" size={14} /> {s.edit}
          </button>
          <button type="button" className="btn-danger btn-small" onClick={onDelete}>
            <Icon name="trash" size={14} /> {t.mailcrm.campaigns.actions.delete}
          </button>
        </div>
      </div>

      <dl className="mc-kv">
        <dt>{personalized ? s.fallbackSubject : s.subject}</dt>
        <dd>{subject || <em className="mc-muted">{step.position > 0 ? s.replyInThread : s.noSubject}</em>}</dd>
        {step.previewText && (
          <>
            <dt>{s.previewText}</dt>
            <dd>{step.previewText}</dd>
          </>
        )}
        <dt>{s.format}</dt>
        <dd>{isHtml ? "HTML" : s.plainText}</dd>
      </dl>
      {body ? (
        <iframe className="mc-preview-frame mc-preview-frame-sm" title={s.bodyFrame} sandbox="" srcDoc={previewDocument(body, isHtml)} />
      ) : (
        <p className="hint">{personalized ? s.noFallback : s.noBody}</p>
      )}

      {!personalized && (
        <div className="mc-block">
          <div className="mc-subhead mc-row-between">
            <span>{s.variantsTitle}</span>
            <button type="button" className="btn-ghost btn-small" onClick={onAddVariant}>
              <Icon name="plus" size={14} /> {s.addVariant}
            </button>
          </div>
          {step.variants.length === 0 ? (
            <p className="hint">{s.noVariants}</p>
          ) : (
            <ul className="mc-variant-list">
              {step.variants.map((v) => (
                <li key={v.id} className={v.enabled ? "" : "off"}>
                  <button
                    type="button"
                    className={`switch sm ${v.enabled ? "on" : ""}`}
                    role="switch"
                    aria-checked={v.enabled}
                    aria-label={format(s.variantToggle, { label: v.label || s.untitled })}
                    onClick={() => onToggleVariant(v)}
                  >
                    <span className="knob" />
                  </button>
                  <div className="mc-variant-text">
                    <b>{v.label || s.untitled}</b>
                    <span className="mc-muted">{v.subject || subject || s.replyInThread}</span>
                    <span className="hint">{snippet(v.body)}</span>
                  </div>
                  <div className="mc-variant-actions">
                    <button type="button" className="btn-link" onClick={() => onPreview(v.id)}>
                      {s.preview}
                    </button>
                    <button type="button" className="btn-link" onClick={() => onEditVariant(v)}>
                      {s.edit}
                    </button>
                    <button type="button" className="btn-link mc-danger-link" onClick={() => onDeleteVariant(v)}>
                      {t.mailcrm.campaigns.actions.delete}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="hint">{s.variantsHint}</p>
        </div>
      )}

      {personalized && (
        <PersonalizedSection
          campaign={campaign}
          step={step}
          personalizedSteps={personalizedSteps}
          leadsCount={leadsCount}
          onChanged={onPersonalizedChanged}
        />
      )}
    </section>
  );
}

/** The click-to-copy variable chips under a body. */
export function VariableChips({ customKeys }: { customKeys: string[] }) {
  const s = t.mailcrm.sequences;
  const toast = useMcToast();
  const vars = ["{{name}}", "{{email}}", "{{unsubscribe_link}}", "{{random: Hi | Hello}}", ...customKeys.map((k) => `{{${k}}}`)];
  return (
    <div className="mc-vars">
      <span className="hint">{s.variables}</span>
      <div className="chip-row">
        {vars.map((v) => (
          <button
            key={v}
            type="button"
            className="mc-var-chip"
            onClick={async () => {
              if (await copyText(v)) toast.info(format(s.copied, { v }));
              else toast.err(t.mailcrm.common.copyFailed);
            }}
          >
            {v}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Why the "Send as HTML" choice may not hold for this step, from the campaign's settings. */
function overrideNotice(campaign: Campaign, position: number, isHtml: boolean): { tone: "warn" | "info"; text: string } | null {
  const s = t.mailcrm.sequences.override;
  if (campaign.sendAllAsText) return { tone: "warn", text: s.allText };
  if (campaign.sendFirstAsText && position === 0) return { tone: "warn", text: s.firstText };
  if ((campaign.trackOpens || campaign.trackClicks) && !isHtml) return { tone: "info", text: s.tracking };
  return null;
}

/** Subject, format, body and preview text: shared by the step form and the variant form. */
function ContentFields({
  idPrefix,
  campaign,
  position,
  subject,
  onSubject,
  subjectLabel,
  subjectPlaceholder,
  isHtml,
  onIsHtml,
  body,
  onBody,
  previewText,
  onPreviewText,
  customKeys,
  errors,
}: {
  idPrefix: string;
  campaign: Campaign;
  position: number;
  subject: string;
  onSubject: (v: string) => void;
  subjectLabel: string;
  subjectPlaceholder?: string;
  isHtml: boolean;
  onIsHtml: (v: boolean) => void;
  body: string;
  onBody: (v: string) => void;
  previewText: string;
  onPreviewText: (v: string) => void;
  customKeys: string[];
  errors: Record<string, string>;
}) {
  const s = t.mailcrm.sequences;
  const notice = overrideNotice(campaign, position, isHtml);
  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-subject`}>{subjectLabel}</label>
        <input id={`${idPrefix}-subject`} value={subject} onChange={(e) => onSubject(e.target.value)} placeholder={subjectPlaceholder} maxLength={998} />
        {errors.subject && <div className="hint mc-err-text">{errors.subject}</div>}
      </div>

      <div className="mc-row-between">
        <label className="mc-check">
          <input type="checkbox" checked={isHtml} onChange={(e) => onIsHtml(e.target.checked)} />
          {s.sendAsHtml}
        </label>
        {notice && <span className={`mc-note ${notice.tone}`}>{notice.text}</span>}
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-body`}>{s.body}</label>
        {isHtml ? (
          <RichTextEditor id={`${idPrefix}-body`} value={body} onChange={onBody} placeholder={s.bodyPlaceholder} invalid={!!errors.body} />
        ) : (
          <textarea id={`${idPrefix}-body`} className="mc-body-text" rows={12} value={body} onChange={(e) => onBody(e.target.value)} placeholder={s.bodyPlaceholder} />
        )}
        {errors.body && <div className="hint mc-err-text">{errors.body}</div>}
        <VariableChips customKeys={customKeys} />
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-pt`}>
          {s.previewText} <span className="mc-muted">{s.previewTextWhat}</span>
        </label>
        <input id={`${idPrefix}-pt`} value={previewText} onChange={(e) => onPreviewText(e.target.value.slice(0, 150))} placeholder={s.previewTextPlaceholder} />
        <div className="hint">{format(s.chars, { n: previewText.length, max: 150 })}</div>
      </div>
    </>
  );
}

function errorsFrom(e: unknown): Record<string, string> {
  if (!(e instanceof McError) || !e.details?.length) return {};
  return Object.fromEntries(e.details.filter((d) => d.field).map((d) => [d.field!.replace(/^fallback/, "").replace(/^./, (c) => c.toLowerCase()), d.message ?? ""]));
}

function StepForm({
  campaign,
  step,
  position,
  customKeys,
  onDirty,
  onPreview,
  onCancel,
  onSaved,
}: {
  campaign: Campaign;
  step: Step | null;
  position: number;
  customKeys: string[];
  onDirty: (dirty: boolean) => void;
  onPreview: (overrides: PreviewOverrides) => void;
  onCancel: () => void;
  onSaved: (step: Step) => void | Promise<void>;
}) {
  const s = t.mailcrm.sequences;
  const toast = useMcToast();
  const personalizedAtStart = step?.sequenceType === "personalized";
  const initial = useMemo(
    () => ({
      type: (step?.sequenceType ?? "standard") as "standard" | "personalized",
      waitDays: step?.waitDays ?? (position === 0 ? 0 : 3),
      // A personalized step's own content is its fallback; the form edits one pair either way.
      subject: (personalizedAtStart ? step?.fallbackSubject : step?.subject) ?? "",
      body: (personalizedAtStart ? step?.fallbackBody : step?.body) ?? "",
      isHtml: step ? (step.isHtml ?? looksLikeHtml((personalizedAtStart ? step.fallbackBody : step.body) ?? "")) : true,
      previewText: step?.previewText ?? "",
    }),
    [step, position, personalizedAtStart],
  );
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);

  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const personalized = form.type === "personalized";

  function validate(): Record<string, string> {
    const e: Record<string, string> = {};
    const bodyEmpty = !form.body.replace(/<[^>]+>/g, "").trim();
    if (!personalized) {
      if (position === 0 && !form.subject.trim()) e.subject = s.errors.firstSubject;
      if (bodyEmpty) e.body = s.errors.body;
    }
    return e;
  }

  async function save() {
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) return;
    setSaving(true);
    setError(null);
    const content: StepInput = personalized
      ? {
          sequenceType: "personalized",
          subject: null,
          body: "",
          fallbackSubject: form.subject.trim() || null,
          fallbackBody: form.body.trim() ? form.body : null,
        }
      : {
          sequenceType: "standard",
          subject: form.subject.trim() || null,
          body: form.body,
          fallbackSubject: null,
          fallbackBody: null,
        };
    const body: StepInput = {
      ...content,
      waitDays: position === 0 ? 0 : form.waitDays,
      isHtml: form.isHtml,
      previewText: form.previewText.trim() || null,
    };
    try {
      const saved = step
        ? await mcFetch<Step>(`campaigns/${campaign.id}/steps/${step.id}`, { method: "PATCH", body })
        : await mcFetch<Step>(`campaigns/${campaign.id}/steps`, { method: "POST", body });
      toast.ok(step ? s.toasts.stepSaved : format(s.toasts.stepAdded, { step: stepLabel(saved.position) }));
      await onSaved(saved);
    } catch (err) {
      setErrors(errorsFrom(err));
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="section mc-step-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      noValidate
    >
      <h3 className="mc-panel-title">{step ? format(s.editTitle, { step: stepLabel(position) }) : format(s.newTitle, { step: stepLabel(position) })}</h3>
      {error && <div className="alert err">{error}</div>}

      <div className="mc-choice-list mc-choice-row">
        {(["standard", "personalized"] as const).map((type) => (
          <label key={type} className={`mc-choice ${form.type === type ? "selected" : ""}`}>
            <input type="radio" name="mc-step-type" checked={form.type === type} onChange={() => set({ type })} />
            <span>
              <b>{s.types[type].label}</b>
              <span className="hint">{s.types[type].hint}</span>
            </span>
          </label>
        ))}
      </div>

      {position > 0 && (
        <div className="field mc-narrow">
          <label htmlFor="mc-step-wait">{s.waitLabel}</label>
          <input
            id="mc-step-wait"
            type="number"
            min={0}
            max={365}
            value={form.waitDays}
            onChange={(e) => set({ waitDays: Math.min(365, Math.max(0, Math.floor(Number(e.target.value) || 0))) })}
          />
          <div className="hint">{s.waitHint}</div>
        </div>
      )}

      {personalized && <div className="alert info">{s.fallbackIntro}</div>}

      <ContentFields
        idPrefix="mc-step"
        campaign={campaign}
        position={position}
        subject={form.subject}
        onSubject={(subject) => set({ subject })}
        subjectLabel={personalized ? s.fallbackSubject : s.subject}
        subjectPlaceholder={position > 0 ? s.subjectFollowUp : undefined}
        isHtml={form.isHtml}
        onIsHtml={(isHtml) => set({ isHtml })}
        body={form.body}
        onBody={(body) => set({ body })}
        previewText={form.previewText}
        onPreviewText={(previewText) => set({ previewText })}
        customKeys={customKeys}
        errors={errors}
      />

      <div className="actions">
        <Button type="submit" className="btn-primary btn-small" loading={saving} disabled={!!step && !dirty}>
          {step ? t.mailcrm.common.saveChanges : s.addStep}
        </Button>
        {step && !personalized && (
          <button
            type="button"
            className="btn-ghost btn-small"
            disabled={saving}
            onClick={() =>
              onPreview({ subject: form.subject || null, body: form.body, isHtml: form.isHtml, previewText: form.previewText || null })
            }
          >
            <Icon name="eye" size={14} /> {s.preview}
          </button>
        )}
        <button type="button" className="btn-ghost btn-small" onClick={onCancel} disabled={saving}>
          {t.mailcrm.common.cancel}
        </button>
        {dirty && <span className="mc-warn-text">{t.mailcrm.common.unsavedBody}</span>}
      </div>
    </form>
  );
}

function VariantForm({
  campaign,
  step,
  variant,
  customKeys,
  onClose,
  onSaved,
}: {
  campaign: Campaign;
  step: Step;
  variant: Variant | null;
  customKeys: string[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const s = t.mailcrm.sequences;
  const toast = useMcToast();
  const initial = useMemo(
    () => ({
      label: variant?.label ?? "",
      subject: variant?.subject ?? "",
      body: variant?.body ?? "",
      isHtml: variant ? (variant.isHtml ?? looksLikeHtml(variant.body)) : (step.isHtml ?? looksLikeHtml(step.body)),
      previewText: variant?.previewText ?? "",
    }),
    [variant, step],
  );
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [askDiscard, setAskDiscard] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));

  async function save() {
    if (!form.body.replace(/<[^>]+>/g, "").trim()) {
      setErrors({ body: s.errors.body });
      return;
    }
    setSaving(true);
    setError(null);
    const body = {
      label: form.label.trim(),
      subject: form.subject.trim() || null,
      body: form.body,
      isHtml: form.isHtml,
      previewText: form.previewText.trim() || null,
    };
    try {
      const base = `campaigns/${campaign.id}/steps/${step.id}/variants`;
      if (variant) await mcFetch(`${base}/${variant.id}`, { method: "PATCH", body });
      else await mcFetch(base, { method: "POST", body });
      toast.ok(variant ? s.toasts.variantSaved : s.toasts.variantAdded);
      await onSaved();
    } catch (e) {
      setErrors(errorsFrom(e));
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  const close = () => (dirty ? setAskDiscard(true) : onClose());

  return (
    <McModal
      title={variant ? s.editVariant : format(s.newVariant, { step: stepLabel(step.position) })}
      size="lg"
      busy={saving}
      onClose={close}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={close} disabled={saving}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className="btn-primary btn-small" loading={saving} onClick={() => void save()}>
            {variant ? t.mailcrm.common.saveChanges : s.addVariant}
          </Button>
        </>
      }
    >
      {error && <div className="alert err">{error}</div>}
      <div className="field">
        <label htmlFor="mc-var-label">{s.variantLabel}</label>
        <input id="mc-var-label" value={form.label} onChange={(e) => set({ label: e.target.value })} maxLength={100} placeholder={s.variantLabelPlaceholder} />
      </div>
      <ContentFields
        idPrefix="mc-var"
        campaign={campaign}
        position={step.position}
        subject={form.subject}
        onSubject={(subject) => set({ subject })}
        subjectLabel={s.subject}
        subjectPlaceholder={s.variantSubjectPlaceholder}
        isHtml={form.isHtml}
        onIsHtml={(isHtml) => set({ isHtml })}
        body={form.body}
        onBody={(body) => set({ body })}
        previewText={form.previewText}
        onPreviewText={(previewText) => set({ previewText })}
        customKeys={customKeys}
        errors={errors}
      />
      {askDiscard && (
        <McConfirm
          title={t.mailcrm.common.unsavedTitle}
          body={t.mailcrm.common.unsavedBody}
          confirmLabel={t.mailcrm.common.discard}
          danger
          onConfirm={onClose}
          onCancel={() => setAskDiscard(false)}
        />
      )}
    </McModal>
  );
}
