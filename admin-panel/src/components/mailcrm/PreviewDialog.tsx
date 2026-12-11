"use client";

import { useEffect, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import McModal from "./McModal";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { rememberedTestTo, rememberTestTo } from "./hooks";
import { previewDocument, stepLabel } from "./campaign-utils";
import type { PreviewResult } from "./types";

export interface PreviewOverrides {
  subject?: string | null;
  body?: string | null;
  isHtml?: boolean | null;
  previewText?: string | null;
}

export interface PreviewLead {
  leadId: string;
  email: string;
  name: string;
}

/**
 * An email as one lead would get it: the variables filled in, the variant or the unsaved edits
 * applied, and (with tracking on) the pixel and links in place. Nothing is logged. "Send test"
 * delivers the same email, its subject marked [TEST], from the campaign's first mailbox.
 */
export default function PreviewDialog({
  campaignId,
  stepId,
  stepPosition,
  variantId = null,
  overrides = null,
  leads,
  onClose,
}: {
  campaignId: string;
  stepId: string;
  stepPosition: number;
  variantId?: string | null;
  overrides?: PreviewOverrides | null;
  leads: PreviewLead[];
  onClose: () => void;
}) {
  const p = t.mailcrm.preview;
  const toast = useMcToast();
  const [leadId, setLeadId] = useState<string>(leads[0]?.leadId ?? "");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [to, setTo] = useState(rememberedTestTo);
  const [sending, setSending] = useState(false);

  const request = (lead: string) => ({
    stepId,
    leadId: lead || null,
    variantId,
    ...(overrides
      ? {
          subjectOverride: overrides.subject ?? null,
          bodyOverride: overrides.body ?? null,
          isHtmlOverride: overrides.isHtml ?? null,
          previewTextOverride: overrides.previewText ?? null,
        }
      : {}),
  });

  useEffect(() => {
    let live = true;
    mcFetch<PreviewResult>(`campaigns/${campaignId}/preview`, { method: "POST", body: request(leadId) })
      .then((r) => {
        if (live) {
          setPreview(r);
          setError(null);
        }
      })
      .catch((e) => live && setError(errorMessage(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // The request depends only on what the dialog was opened with and the chosen lead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId]);

  async function sendTest() {
    const email = to.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.err(p.badTo);
      return;
    }
    setSending(true);
    try {
      const r = await mcFetch<{ fromEmail: string; toEmail: string }>(`campaigns/${campaignId}/send-test`, {
        method: "POST",
        body: { ...request(leadId), toEmail: email },
      });
      rememberTestTo(email);
      toast.ok(format(p.sent, { to: r.toEmail, from: r.fromEmail }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <McModal title={format(p.title, { step: stepLabel(stepPosition) })} size="lg" onClose={onClose} busy={sending}>
      <div className="mc-preview-head">
        <div className="field">
          <label htmlFor="mc-pv-lead">{p.asLead}</label>
          <select
            id="mc-pv-lead"
            value={leadId}
            onChange={(e) => {
              setLoading(true);
              setLeadId(e.target.value);
            }}
          >
            <option value="">{p.placeholderLead}</option>
            {leads.map((l) => (
              <option key={l.leadId} value={l.leadId}>
                {l.name ? `${l.name} <${l.email}>` : l.email}
              </option>
            ))}
          </select>
        </div>
        {overrides && <p className="hint">{p.unsaved}</p>}
      </div>

      {error && <div className="alert err">{error}</div>}
      {preview?.trackingNote && <div className="alert info">{preview.trackingNote}</div>}

      {loading && !preview ? (
        <p className="hint">{t.common.loadingLabel}</p>
      ) : (
        preview && (
          <div className={`mc-preview ${loading ? "mc-stale" : ""}`}>
            <dl className="mc-kv">
              <dt>{p.subject}</dt>
              <dd>{preview.subject || <em className="mc-muted">{t.mailcrm.sequences.replyInThread}</em>}</dd>
              {preview.previewText && (
                <>
                  <dt>{p.previewText}</dt>
                  <dd>{preview.previewText}</dd>
                </>
              )}
              {preview.variantLabel && (
                <>
                  <dt>{p.variant}</dt>
                  <dd>{preview.variantLabel}</dd>
                </>
              )}
              <dt>{p.format}</dt>
              <dd>{preview.isHtml ? p.html : p.text}</dd>
            </dl>
            <iframe className="mc-preview-frame" title={p.frameTitle} sandbox="" srcDoc={previewDocument(preview.body, preview.isHtml)} />
          </div>
        )
      )}

      <form
        className="mc-send-test"
        onSubmit={(e) => {
          e.preventDefault();
          void sendTest();
        }}
      >
        <div className="field">
          <label htmlFor="mc-pv-to">{p.sendTestTo}</label>
          <input id="mc-pv-to" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" />
          <div className="hint">{p.sendTestHint}</div>
        </div>
        <Button type="submit" className="btn-primary btn-small" loading={sending}>
          {p.sendTest}
        </Button>
      </form>
    </McModal>
  );
}
