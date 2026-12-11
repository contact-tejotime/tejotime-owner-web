import { one } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { isMailSendError } from '../../integrations/mail/types';
import { campaignRow, firstMailbox, type CampaignRow } from './campaigns.service';
import type { PreviewInput, SendTestInput } from './campaigns.schemas';
import { previewUnsubscribeUrl, trackingBaseFor } from './config';
import { smtpCredentials } from './credentials';
import {
  PLACEHOLDER_LEAD,
  RenderContext,
  leadData,
  looksLikeHtml,
  normalizeEmailHtml,
  preheaderHtml,
  renderTemplate,
  type LeadData,
} from './render';
import { SEND_TEST_TIMEOUT_MS, withTimeout } from './smtp.service';
import type { StepRow, VariantRow } from './steps.service';
import { injectTracking } from './tracking';
import { sendFromMailbox } from './transport';

/**
 * "Preview as a lead" and "Send test" for a step (docs/mailcrm.md §Sequences), Quickly's
 * /preview and /send-test. Both render exactly as the sender will: the same variables, the same
 * random picks across subject and body, the same HTML clean-up. Unsaved edits can be previewed
 * (the *Override fields); a chosen variant wins over them, as in Quickly. A personalized step
 * shows the lead's own copy, else its fallback copy. A test send writes no log row.
 */

interface Content {
  step: StepRow;
  subject: string;
  body: string;
  isHtml: boolean;
  previewText: string | null;
  variantLabel: string | null;
}

async function resolveContent(campaignId: string, input: PreviewInput): Promise<Content> {
  const step = await one<StepRow>('select * from mailcrm_step where id = $1 and campaign_id = $2', [input.stepId, campaignId]);
  if (!step) throw Errors.notFound('Step not found');

  let subject = step.subject ?? '';
  let body = step.body ?? '';
  let isHtml: boolean | null = step.is_html;
  let previewText = step.preview_text;

  // A personalized step sends the lead's own copy, field by field, else the fallback copy.
  if (step.sequence_type === 'personalized') {
    const own =
      input.leadId &&
      (await one<{ subject: string | null; body: string | null; is_html: boolean | null }>(
        `select ce.subject, ce.body, ce.is_html from mailcrm_custom_email ce
           join mailcrm_campaign_lead cl on cl.id = ce.campaign_lead_id
          where cl.campaign_id = $1 and cl.lead_id = $2 and ce.step_id = $3`,
        [campaignId, input.leadId, step.id],
      ));
    subject = own && own.subject !== null ? own.subject : step.fallback_subject || subject;
    body = own && own.body !== null ? own.body : step.fallback_body || body;
    if (own && own.is_html !== null) isHtml = own.is_html;
  }

  if (input.subjectOverride !== undefined && input.subjectOverride !== null) subject = input.subjectOverride;
  if (input.bodyOverride !== undefined && input.bodyOverride !== null) body = input.bodyOverride;
  if (input.isHtmlOverride !== undefined && input.isHtmlOverride !== null) isHtml = input.isHtmlOverride;
  if (input.previewTextOverride !== undefined) previewText = input.previewTextOverride;

  let variantLabel: string | null = null;
  if (input.variantId) {
    const v = await one<VariantRow>('select * from mailcrm_step_variant where id = $1 and step_id = $2', [input.variantId, step.id]);
    if (!v) throw Errors.notFound('Variant not found');
    body = v.body ?? '';
    subject = v.subject || step.subject || '';
    isHtml = v.is_html ?? step.is_html;
    if (v.preview_text !== null) previewText = v.preview_text;
    variantLabel = v.label || 'Variant';
  }
  // A step saved before "Send as HTML" existed is judged by its body, as the sender does.
  return { step, subject, body, isHtml: isHtml ?? looksLikeHtml(body), previewText, variantLabel };
}

async function leadVariables(leadId: string | null | undefined, fallback: LeadData): Promise<LeadData> {
  if (!leadId) return fallback;
  const lead = await one<{ name: string; email: string; custom_data: Record<string, unknown> }>(
    'select name, email, custom_data from mailcrm_lead where id = $1',
    [leadId],
  );
  if (!lead) throw Errors.notFound('Lead not found');
  return leadData({ name: lead.name, email: lead.email, customData: lead.custom_data });
}

/** The mailbox signature as `{{signature}}`, unless the lead has a custom field of that name. */
function withSender(data: LeadData, mailbox: { signature?: string | null } | null): LeadData {
  if (!mailbox?.signature || Object.prototype.hasOwnProperty.call(data, 'signature')) return data;
  return { ...data, signature: mailbox.signature };
}

export interface PreviewResult {
  subject: string;
  body: string;
  isHtml: boolean;
  previewText: string | null;
  stepPosition: number;
  variantLabel: string | null;
  trackingNote: string | null;
}

export async function previewEmail(campaignId: string, input: PreviewInput): Promise<PreviewResult> {
  const campaign: CampaignRow = await campaignRow(campaignId);
  const c = await resolveContent(campaignId, input);
  const mailbox = await firstMailbox(campaignId);
  const base = trackingBaseFor(mailbox ?? {});
  const data = withSender({ ...(await leadVariables(input.leadId, PLACEHOLDER_LEAD)), unsubscribe_link: previewUnsubscribeUrl(mailbox) }, mailbox);

  const ctx = new RenderContext();
  let body = renderTemplate(c.body, data, ctx);
  const subject = renderTemplate(c.subject, data, ctx);
  const previewText = c.previewText ? renderTemplate(c.previewText, data, ctx) : null;
  if (c.isHtml) body = normalizeEmailHtml(body);

  let trackingNote: string | null = null;
  if (c.isHtml && (campaign.track_opens || campaign.track_clicks)) {
    body = injectTracking(body, base, { trackOpens: campaign.track_opens, trackClicks: campaign.track_clicks, openToken: 'preview' }).html;
    trackingNote = 'Tracking links in a preview are placeholders; real ones are made when the email is sent.';
  }
  return { subject, body, isHtml: c.isHtml, previewText, stepPosition: c.step.position, variantLabel: c.variantLabel, trackingNote };
}

/** "[TEST] <subject>" from the campaign's first mailbox, to any address. Not logged, not tracked. */
export async function sendTestEmail(campaignId: string, input: SendTestInput) {
  await campaignRow(campaignId);
  const c = await resolveContent(campaignId, input);
  const mailbox = await firstMailbox(campaignId);
  if (!mailbox) throw Errors.validation('This campaign has no mailbox to send from');
  if (!smtpCredentials(mailbox)) {
    throw new AppError(409, 'MAILBOX_NOT_IN_ENV', `${mailbox.email} has no password in MAILCRM_MAILBOXES, so it cannot send`);
  }
  const data = withSender(
    { ...(await leadVariables(input.leadId, { name: 'Test User', email: input.toEmail })), unsubscribe_link: previewUnsubscribeUrl(mailbox) },
    mailbox,
  );
  const ctx = new RenderContext();
  let body = renderTemplate(c.body, data, ctx);
  const subject = `[TEST] ${renderTemplate(c.subject, data, ctx) || '(no subject)'}`;
  const fromName = renderTemplate(mailbox.display_name, data, ctx);
  if (c.isHtml) {
    body = normalizeEmailHtml(body);
    if (c.previewText) body = preheaderHtml(renderTemplate(c.previewText, data, ctx)) + body;
  }
  try {
    const r = await withTimeout(
      // A test is not a campaign send: it must not count against the mailbox's send health.
      sendFromMailbox(mailbox, { to: input.toEmail, subject, fromName, ...(c.isHtml ? { html: body } : { text: body }) }, { recordHealth: false }),
      SEND_TEST_TIMEOUT_MS,
      'The test send timed out — the relay did not answer in time.',
    );
    return { ok: true as const, messageId: r.messageId, fromEmail: mailbox.email, toEmail: input.toEmail };
  } catch (err) {
    const kind = isMailSendError(err) ? err.kind : 'timeout';
    throw new AppError(502, 'SEND_FAILED', (err as Error).message || 'The test email could not be sent', [
      { field: 'kind', rule: kind, message: kind },
    ]);
  }
}
