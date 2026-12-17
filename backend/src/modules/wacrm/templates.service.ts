import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { many, one, exec } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { WHATSAPP_TEMPLATES } from '../../config/whatsapp-templates';
import {
  createWhatsAppTemplate,
  customerTemplateNames,
  deleteWhatsAppTemplate,
  editWhatsAppTemplate,
  getWhatsAppTemplate,
  listWhatsAppTemplates,
  uploadWhatsAppTemplateSample,
  whatsappTemplatesReady,
  type MetaTemplate,
  type TemplateApiFailure,
} from '../../integrations/whatsapp';
import { getObjectBytes, putObject, signDownload } from '../../integrations/storage';
import { isSafeFetchError, safeFetchBuffer } from '../../lib/safe-fetch';
import {
  buildMetaTemplatePayload,
  canEditTemplateCategory,
  isMediaHeaderKind,
  MEDIA_HEADER_SPECS,
  normalizeCategory,
  pickTemplateLanguage,
  templateFieldsFromMeta,
  validateTemplatePayload,
  type TemplateButton,
  type TemplateForSend,
  type TemplatePayload,
  type TemplateSampleValues,
} from '../../lib/wacrm-templates';
import { clearsRejectionReason, normalizeQualityScore, normalizeTemplateStatus } from '../../lib/wacrm-template-status';
import { baseMime, WACRM_KEY_PATTERN } from './media.service';
import { isUniqueViolation } from './stores';

/**
 * WACRM's template manager (docs/wacrm.md): the CRM's Meta-synced list, create, edit and delete,
 * on the WhatsApp Business account in WHATSAPP_WABA_ID. WhatsApp Messaging keeps its own
 * code-defined templates (config/whatsapp-templates.ts); both send through the same account.
 *
 * PROTECTED templates: a sync brings in every template on the account, including the three
 * customer messages (booking confirmation, reminder, review request) and WhatsApp Messaging's own.
 * Editing or deleting one here would break those features in production, so they are listed with
 * a lock and every change to them is refused (409 TEMPLATE_PROTECTED).
 */

export interface TemplateRow {
  id: string;
  name: string;
  language: string;
  category: 'Marketing' | 'Utility' | 'Authentication';
  header_type: 'text' | 'image' | 'video' | 'document' | null;
  header_content: string | null;
  header_handle: string | null;
  header_media_key: string | null;
  body_text: string;
  footer_text: string | null;
  buttons: TemplateButton[] | null;
  sample_values: TemplateSampleValues | null;
  status: string;
  meta_template_id: string | null;
  rejection_reason: string | null;
  quality_score: 'GREEN' | 'YELLOW' | 'RED' | null;
  submission_error: string | null;
  last_submitted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** The statuses Meta lets an existing template be edited from. */
const EDITABLE_STATUSES = new Set(['APPROVED', 'REJECTED', 'PAUSED']);

/** The names this manager must never change: the customer messages and WhatsApp Messaging's. */
export function protectedTemplateNames(): Set<string> {
  return new Set([...customerTemplateNames(), ...WHATSAPP_TEMPLATES.map((t) => t.name)]);
}

function assertNotProtected(name: string): void {
  if (protectedTemplateNames().has(name)) {
    throw Errors.conflict(
      'TEMPLATE_PROTECTED',
      'TejoTime sends this template to customers or stores, so it cannot be changed here. Change it in WhatsApp Manager, and in the code that sends it.',
    );
  }
}

/** The CRM's MessageTemplate, plus `protected`. A sample file is served by the owner-only media route. */
export function templateDto(row: TemplateRow, locked = protectedTemplateNames()) {
  return {
    id: row.id,
    user_id: null,
    name: row.name,
    category: row.category,
    language: row.language,
    header_type: row.header_type,
    header_content: row.header_content,
    header_handle: row.header_handle,
    header_media_url: row.header_media_key ? `/api/wacrm/media/${row.header_media_key}` : null,
    body_text: row.body_text,
    footer_text: row.footer_text,
    buttons: row.buttons,
    sample_values: row.sample_values,
    status: row.status,
    meta_template_id: row.meta_template_id,
    rejection_reason: row.rejection_reason,
    quality_score: row.quality_score,
    submission_error: row.submission_error,
    last_submitted_at: row.last_submitted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    protected: locked.has(row.name),
  };
}

export async function listTemplates() {
  const rows = await many<TemplateRow>('select * from wacrm_template order by created_at desc, id');
  const locked = protectedTemplateNames();
  return { templates: rows.map((r) => templateDto(r, locked)) };
}

// ---------------------------------------------------------------------------------------------
// Meta's answers, as errors the panel can show
// ---------------------------------------------------------------------------------------------

const NOT_CONFIGURED = 'Set WHATSAPP_WABA_ID (and WHATSAPP_ACCESS_TOKEN) on the server to manage templates.';

function metaError(failure: TemplateApiFailure, fallback: string): AppError {
  switch (failure.reason) {
    case 'disabled':
    case 'no_waba':
      return Errors.conflict('TEMPLATES_NOT_CONFIGURED', NOT_CONFIGURED);
    case 'no_app_id':
      return Errors.conflict(
        'TEMPLATE_HEADER_UPLOADS_OFF',
        'Templates with a photo, video or document header need WHATSAPP_APP_ID set on the server (it is used for Meta’s resumable upload). Add it, or remove the media header.',
      );
    case 'network':
      return new AppError(502, 'META_UNREACHABLE', 'Could not reach WhatsApp. Try again in a minute.');
    case 'refused':
      // Meta's template-creation limit (100 an hour) comes back as an application rate limit.
      if (failure.metaCode === 4 || failure.metaCode === 80008 || /\b429\b/.test(failure.message ?? '')) {
        return Errors.rateLimited('Meta rate limit hit (100 template creates per hour). Try again later.');
      }
      return new AppError(502, 'META_REFUSED', failure.message || fallback);
  }
}

// ---------------------------------------------------------------------------------------------
// Header samples
// ---------------------------------------------------------------------------------------------

export const OWN_MEDIA_PREFIX = '/api/wacrm/media/';

/**
 * Meta wants a media header's sample as a resumable-upload handle; a link is refused (#230/#562).
 * The sample is either a file the form uploaded (an `/api/wacrm/media/wacrm/…` path) or a public
 * link someone pasted, which is fetched once through the SSRF guard and kept as our own copy, so
 * the template never depends on someone else's server again. Returns the stored key, and puts the
 * handle on the payload.
 */
async function prepareHeaderSample(payload: TemplatePayload): Promise<string | null> {
  const kind = payload.header_type;
  if (!isMediaHeaderKind(kind)) return null;
  const source = payload.header_media_url?.trim();
  if (!source) throw Errors.validation(`${kind} header requires a sample file: upload one, or paste a public link.`);
  if (!env.WHATSAPP_APP_ID) throw metaError({ ok: false, reason: 'no_app_id' }, '');

  const file = await loadHeaderFile(kind, source, 'template');
  const upload = await uploadWhatsAppTemplateSample({ bytes: file.bytes, mimeType: file.mime, fileName: `header.${file.ext}` });
  if (!upload.ok) throw metaError(upload, 'Header media upload failed.');
  payload.header_handle = upload.handle;
  return file.key;
}

/**
 * A media header's file, from our own `/api/wacrm/media/<key>` path or a public link (fetched with
 * the SSRF guard and kept in our bucket under `wacrm/<folder>/`, so what was used can be shown
 * later). Checked against Meta's type and size limits for that kind of header. Used for a
 * template's sample and for a broadcast's header (broadcasts.service.ts).
 */
export async function loadHeaderFile(
  kind: 'image' | 'video' | 'document',
  source: string,
  folder: 'template' | 'outbound',
): Promise<{ key: string; bytes: Buffer; mime: string; ext: string }> {
  const spec = MEDIA_HEADER_SPECS[kind];
  const tooLarge = (size: number) =>
    Errors.validation(`Header ${kind} is ${(size / 1024 / 1024).toFixed(1)} MB — Meta's limit is ${spec.maxBytes / 1024 / 1024} MB.`);

  let key: string;
  let bytes: Buffer;
  let mime: string;
  if (source.startsWith(OWN_MEDIA_PREFIX)) {
    key = decodeURIComponent(source.slice(OWN_MEDIA_PREFIX.length));
    if (!WACRM_KEY_PATTERN.test(key) || key.includes('..')) throw Errors.validation('header_media_url must be a valid URL.');
    let stored: Awaited<ReturnType<typeof getObjectBytes>>;
    try {
      stored = await getObjectBytes(key, spec.maxBytes);
    } catch (err) {
      if ((err as Error)?.message === 'File too large') throw tooLarge(spec.maxBytes + 1);
      throw err;
    }
    if (!stored) throw Errors.validation('The header file is no longer there. Upload it again.');
    bytes = stored.bytes;
    mime = baseMime(stored.contentType);
  } else {
    try {
      const fetched = await safeFetchBuffer(source, { maxBytes: spec.maxBytes, accept: [...spec.mimeTypes], timeoutMs: 10_000 });
      bytes = fetched.body;
      mime = baseMime(fetched.contentType);
    } catch (err) {
      if (isSafeFetchError(err)) {
        if (err.code === 'TOO_LARGE') throw tooLarge(spec.maxBytes + 1);
        if (err.code === 'BAD_TYPE') throw Errors.validation(`Header ${kind} must be ${spec.formats}.`);
        if (err.code === 'HTTP_ERROR') throw Errors.validation(`Header ${kind} URL could not be read. It must be publicly reachable.`);
      }
      throw Errors.validation('Could not fetch the header media URL. Make sure it is publicly reachable.');
    }
    key = '';
  }

  if (mime && !spec.mimeTypes.includes(mime)) {
    throw Errors.validation(`Header ${kind} must be ${spec.formats} (got ${mime}).`);
  }
  if (bytes.byteLength === 0) throw Errors.validation(`Header ${kind} is empty.`);
  if (bytes.byteLength > spec.maxBytes) throw tooLarge(bytes.byteLength);
  const useMime = spec.mimeTypes.includes(mime) ? mime : spec.mimeTypes[0];

  const ext = spec.extensions[useMime];
  if (!key) {
    const now = new Date();
    key = `wacrm/${folder}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.${ext}`;
    await putObject(key, useMime, bytes);
  }
  return { key, bytes, mime: useMime, ext };
}

// ---------------------------------------------------------------------------------------------
// Create, edit, delete, sync
// ---------------------------------------------------------------------------------------------

function checked(payload: TemplatePayload): void {
  try {
    validateTemplatePayload(payload);
  } catch (e) {
    throw Errors.validation(e instanceof Error ? e.message : 'Validation failed.');
  }
}

/** pg sends a JS array as a Postgres array, not JSON, so jsonb values are serialised here. */
const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value));

/** The column values a submitted form sets. */
function formColumns(payload: TemplatePayload, mediaKey: string | null) {
  const media = isMediaHeaderKind(payload.header_type);
  return [
    payload.category,
    payload.header_type ?? null,
    payload.header_type === 'text' ? (payload.header_content ?? null) : null,
    media ? (payload.header_handle ?? null) : null,
    media ? mediaKey : null,
    payload.body_text,
    payload.footer_text ?? null,
    json(payload.buttons?.length ? payload.buttons : null),
    json(payload.sample_values ?? null),
  ];
}

/**
 * Submits a new template to Meta and keeps it. A Meta refusal keeps the form as a DRAFT with the
 * reason, so it can be fixed and sent again (the CRM's behaviour); a DRAFT is the one kind of row a
 * new submission with the same name and language may take over.
 */
export async function submitTemplate(payload: TemplatePayload) {
  if (payload.category === 'Authentication') {
    throw Errors.validation(
      'AUTHENTICATION templates are not yet supported here — create them in Meta WhatsApp Manager and use "Sync from Meta".',
    );
  }
  checked(payload);
  assertNotProtected(payload.name);
  if (!whatsappTemplatesReady()) throw Errors.conflict('TEMPLATES_NOT_CONFIGURED', NOT_CONFIGURED);

  const existing = await one<{ id: string; status: string; meta_template_id: string | null }>(
    'select id, status, meta_template_id from wacrm_template where name = $1 and language = $2',
    [payload.name, payload.language],
  );
  if (existing && !(existing.meta_template_id === null && existing.status === 'DRAFT')) {
    throw Errors.conflict(
      'TEMPLATE_EXISTS',
      `A template named ${payload.name} (${payload.language}) already exists. Edit or resubmit that template instead of creating a new one.`,
    );
  }

  const mediaKey = await prepareHeaderSample(payload);
  const meta = await createWhatsAppTemplate(buildMetaTemplatePayload(payload));

  const save = async (status: string, metaTemplateId: string | null, submissionError: string | null) => {
    const values = [payload.name, payload.language, ...formColumns(payload, mediaKey), status, metaTemplateId, submissionError];
    const sql = existing
      ? `update wacrm_template set
           name = $1, language = $2, category = $3, header_type = $4, header_content = $5, header_handle = $6,
           header_media_key = $7, body_text = $8, footer_text = $9, buttons = $10, sample_values = $11,
           status = $12, meta_template_id = $13, submission_error = $14, rejection_reason = null,
           quality_score = null, last_submitted_at = now(), updated_at = now()
         where id = $15 and meta_template_id is null
         returning *`
      : `insert into wacrm_template
           (name, language, category, header_type, header_content, header_handle, header_media_key, body_text,
            footer_text, buttons, sample_values, status, meta_template_id, submission_error, last_submitted_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
         returning *`;
    try {
      return await one<TemplateRow>(sql, existing ? [...values, existing.id] : values);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw Errors.conflict('TEMPLATE_EXISTS', `A template named ${payload.name} (${payload.language}) already exists.`);
      }
      throw err;
    }
  };

  if (!meta.ok) {
    const error = metaError(meta, 'Meta submit failed.');
    await save('DRAFT', null, error.message).catch((err) => logger.warn({ err }, 'WACRM: could not keep the refused template'));
    throw error;
  }

  const row = await save(normalizeTemplateStatus(meta.status), meta.id, null).catch((err) => {
    // Meta has it but we could not keep it: "Sync from Meta" brings it back.
    logger.error({ err, metaTemplateId: meta.id }, 'WACRM: template submitted but not saved');
    throw Errors.internal('Submitted to Meta but failed to save locally. Run "Sync from Meta" to recover.');
  });
  if (!row) throw Errors.conflict('TEMPLATE_EXISTS', 'This draft was submitted from another tab. Refresh the list.');
  return { success: true, template: templateDto(row), dry_run: false };
}

/** Edits a template Meta already has; it goes back to review. The name and language cannot change. */
export async function editTemplate(id: string, input: TemplatePayload) {
  const existing = await one<TemplateRow>('select * from wacrm_template where id = $1', [id]);
  if (!existing) throw Errors.notFound('Template not found.');
  assertNotProtected(existing.name);
  if (!existing.meta_template_id) {
    throw Errors.validation('This template was never submitted to Meta — use New Template to submit it instead.');
  }
  if (!EDITABLE_STATUSES.has(existing.status)) {
    throw Errors.validation(`Templates in status ${existing.status} cannot be edited. Allowed: APPROVED, REJECTED, PAUSED.`);
  }
  if (input.category === 'Authentication' || existing.category === 'Authentication') {
    throw Errors.validation('AUTHENTICATION templates are not editable here — manage them in Meta WhatsApp Manager.');
  }
  // Meta identifies a template by name + language, so an edit keeps both whatever the form says.
  const payload: TemplatePayload = { ...input, name: existing.name, language: existing.language, header_handle: undefined };
  checked(payload);
  const categoryChanged = payload.category !== existing.category;
  if (categoryChanged && !canEditTemplateCategory(existing.status)) {
    throw Errors.validation("Meta doesn't allow changing the category of an approved template. Create a new template instead.");
  }

  const mediaKey = await prepareHeaderSample(payload);
  const meta = buildMetaTemplatePayload(payload);
  const result = await editWhatsAppTemplate(existing.meta_template_id, {
    components: meta.components,
    ...(categoryChanged ? { category: meta.category } : {}),
  });
  if (!result.ok) {
    const error = metaError(result, 'Meta edit failed.');
    await exec(
      'update wacrm_template set submission_error = $2, last_submitted_at = now(), updated_at = now() where id = $1',
      [id, error.message],
    );
    throw error;
  }

  const row = await one<TemplateRow>(
    `update wacrm_template set
       category = $2, header_type = $3, header_content = $4, header_handle = $5, header_media_key = $6, body_text = $7,
       footer_text = $8, buttons = $9, sample_values = $10, status = 'PENDING', submission_error = null,
       rejection_reason = null, last_submitted_at = now(), updated_at = now()
     where id = $1
     returning *`,
    [id, ...formColumns(payload, mediaKey)],
  );
  if (!row) throw Errors.internal('Edited on Meta but failed to save locally. Run "Sync from Meta" to recover.');
  return { success: true, template: templateDto(row), dry_run: false };
}

/** Deletes the template on Meta (that language only) and here. A local-only draft skips Meta. */
export async function deleteTemplate(id: string) {
  const existing = await one<{ name: string; meta_template_id: string | null }>(
    'select name, meta_template_id from wacrm_template where id = $1',
    [id],
  );
  if (!existing) throw Errors.notFound('Template not found.');
  assertNotProtected(existing.name);
  if (existing.meta_template_id) {
    if (!whatsappTemplatesReady()) throw Errors.conflict('TEMPLATES_NOT_CONFIGURED', 'WhatsApp not configured — cannot delete on Meta.');
    const result = await deleteWhatsAppTemplate({ name: existing.name, metaTemplateId: existing.meta_template_id });
    if (!result.ok) throw metaError(result, 'Meta delete failed.');
  }
  // A broadcast that used it keeps its own copy of the name and components (template_id goes null).
  await exec('delete from wacrm_template where id = $1', [id]);
  return { success: true, dry_run: false };
}

/**
 * Meta → here, by name + language. Templates that exist only here (drafts) are kept, so drift is
 * visible. A media header's own sample file is kept while the header is still media.
 */
export async function syncTemplates() {
  if (!whatsappTemplatesReady()) throw Errors.conflict('TEMPLATES_NOT_CONFIGURED', NOT_CONFIGURED);
  const list = await listWhatsAppTemplates();
  if (!list.ok) throw metaError(list, 'Failed to sync templates');

  let inserted = 0;
  let updated = 0;
  const errors: { name: string; language: string; message: string }[] = [];
  for (const t of list.templates) {
    try {
      if (await upsertMetaTemplate(t)) inserted++;
      else updated++;
    } catch (err) {
      logger.warn({ err, template: t.name }, 'WACRM: template sync row failed');
      errors.push({ name: t.name, language: t.language, message: (err as Error)?.message ?? 'failed' });
    }
  }
  return { success: errors.length === 0, total: list.templates.length, inserted, updated, errors, truncated: list.truncated };
}

/**
 * Reads one template from Meta and stores it as a sync would. The webhook calls it after a template
 * event (2026-12-17): the event names a template but carries none of its text, so a template made in
 * WhatsApp Manager used to show as an empty card until someone pressed Sync from Meta. Never throws:
 * a failure leaves the row as the event wrote it, for the next sync.
 */
export async function refreshTemplateFromMeta(metaTemplateId: string): Promise<'inserted' | 'updated' | 'skipped'> {
  if (!whatsappTemplatesReady()) return 'skipped';
  try {
    const read = await getWhatsAppTemplate(metaTemplateId);
    if (!read.ok) {
      logger.warn({ metaTemplateId, reason: read.reason, metaCode: read.metaCode }, 'WACRM: template text not fetched; the next sync fills it');
      return 'skipped';
    }
    return (await upsertMetaTemplate(read.template)) ? 'inserted' : 'updated';
  } catch (err) {
    logger.warn({ err, metaTemplateId }, 'WACRM: template text not stored; the next sync fills it');
    return 'skipped';
  }
}

/** Stores one of Meta's templates by name + language. Returns whether the row is new. */
async function upsertMetaTemplate(t: MetaTemplate): Promise<boolean> {
  const fields = templateFieldsFromMeta(t.components);
  const status = normalizeTemplateStatus(t.status);
  const reason = t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null;
  const row = await one<{ inserted: boolean }>(
    `insert into wacrm_template
       (name, language, category, header_type, header_content, header_handle, body_text, footer_text, buttons,
        sample_values, status, meta_template_id, quality_score, rejection_reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (name, language) do update set
       category = excluded.category, header_type = excluded.header_type, header_content = excluded.header_content,
       header_handle = excluded.header_handle,
       header_media_key = case when excluded.header_type in ('image', 'video', 'document')
                               then wacrm_template.header_media_key end,
       body_text = excluded.body_text, footer_text = excluded.footer_text, buttons = excluded.buttons,
       sample_values = excluded.sample_values, status = excluded.status,
       meta_template_id = excluded.meta_template_id, quality_score = excluded.quality_score,
       rejection_reason = case when $15 then null
                               else coalesce(excluded.rejection_reason, wacrm_template.rejection_reason) end,
       submission_error = null, updated_at = now()
     returning (xmax = 0) as inserted`,
    [
      t.name,
      t.language,
      normalizeCategory(t.category),
      fields.header_type,
      fields.header_content,
      fields.header_handle,
      fields.body_text,
      fields.footer_text,
      json(fields.buttons),
      json(fields.sample_values),
      status,
      t.id,
      normalizeQualityScore(t.quality_score?.score),
      status === 'REJECTED' ? reason : null,
      clearsRejectionReason(status),
    ],
  );
  return row?.inserted === true;
}

// ---------------------------------------------------------------------------------------------
// For sends (the inbox and broadcasts)
// ---------------------------------------------------------------------------------------------

/** The stored template a send names, matched on language as the CRM did (en ↔ en_US). */
export async function findTemplateForSend(name: string, language?: string | null): Promise<TemplateRow | null> {
  const rows = await many<TemplateRow>('select * from wacrm_template where name = $1', [name]);
  return pickTemplateLanguage(rows, language);
}

/**
 * The template as the send builder reads it, with its own sample file as a link Meta can fetch
 * (signed for an hour: Meta downloads it while sending).
 */
export async function templateForSend(row: TemplateRow): Promise<TemplateForSend> {
  return {
    body_text: row.body_text,
    header_type: row.header_type,
    header_content: row.header_content,
    header_media_url: row.header_media_key ? await signDownload(row.header_media_key, { expiresIn: 3600 }) : null,
    buttons: row.buttons,
  };
}

/** A send-time header override from the panel: our own file becomes a signed link; others pass through. */
export async function headerLinkForSend(url: string | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  if (!url.startsWith(OWN_MEDIA_PREFIX)) return url;
  const key = decodeURIComponent(url.slice(OWN_MEDIA_PREFIX.length));
  if (!WACRM_KEY_PATTERN.test(key) || key.includes('..')) throw Errors.validation('That header file is not one of ours.');
  return signDownload(key, { expiresIn: 3600 });
}
