import { exec, many, one, transaction } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { validateInteractivePayload } from '../../lib/wacrm-interactive';
import { WACRM_ACCOUNT_ID } from './session.service';
import { assertContact, isForeignKeyViolation, isUniqueViolation } from './stores';

/**
 * WACRM's catalogues and the facts kept ABOUT a store (docs/wacrm.md): tags, custom fields and
 * their values, notes, quick replies. Rows come back in the CRM's own shapes (types/index.ts):
 * `contact_id` is the store's business id, `user_id` the admin who wrote it.
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ---- tags -----------------------------------------------------------------------------------------

interface TagRow {
  id: string;
  name: string;
  color: string;
  created_by: string | null;
  created_at: Date;
}

export const tagDto = (r: TagRow) => ({
  id: r.id,
  user_id: r.created_by ?? '',
  account_id: WACRM_ACCOUNT_ID,
  name: r.name,
  color: r.color,
  created_at: r.created_at.toISOString(),
});

export async function listTags() {
  return (await many<TagRow>('select id, name, color, created_by, created_at from wacrm_tag order by lower(name), id')).map(tagDto);
}

export async function createTag(adminId: string, input: { name: string; color?: string }) {
  try {
    const row = await one<TagRow>(
      `insert into wacrm_tag (name, color, created_by) values ($1, coalesce($2, '#6366f1'), $3)
       returning id, name, color, created_by, created_at`,
      [input.name, input.color ?? null, adminId],
    );
    return tagDto(row!);
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.conflict('TAG_EXISTS', 'A tag with this name already exists');
    throw err;
  }
}

export async function updateTag(id: string, input: { name?: string; color?: string }) {
  try {
    const row = await one<TagRow>(
      `update wacrm_tag set name = coalesce($2, name), color = coalesce($3, color), updated_at = now()
        where id = $1 returning id, name, color, created_by, created_at`,
      [id, input.name ?? null, input.color ?? null],
    );
    if (!row) throw Errors.notFound('Tag not found');
    return tagDto(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.conflict('TAG_EXISTS', 'A tag with this name already exists');
    throw err;
  }
}

export async function deleteTag(id: string) {
  // Its store links go with it (cascade). Broadcast filters that named it simply match nothing.
  if (!(await exec('delete from wacrm_tag where id = $1', [id]))) throw Errors.notFound('Tag not found');
  return { ok: true };
}

/** A store's tags, as the CRM's `contact_tags.select("id, tag_id, tags(*)")` returned them. */
export async function contactTags(businessId: string) {
  await assertContact(businessId);
  const rows = await many<TagRow & { link_id: string }>(
    `select bt.id as link_id, t.id, t.name, t.color, t.created_by, t.created_at
       from wacrm_business_tag bt join wacrm_tag t on t.id = bt.tag_id
      where bt.business_id = $1 order by lower(t.name)`,
    [businessId],
  );
  return rows.map((r) => ({ id: r.link_id, contact_id: businessId, tag_id: r.id, tags: tagDto(r) }));
}

export async function addContactTag(businessId: string, tagId: string) {
  await assertContact(businessId);
  try {
    const added = await exec(
      `insert into wacrm_business_tag (business_id, tag_id) values ($1, $2) on conflict (business_id, tag_id) do nothing`,
      [businessId, tagId],
    );
    // Touch the conversation so the inbox's poll redraws the chips.
    await touchConversation(businessId);
    return { ok: true, added: added > 0 };
  } catch (err) {
    if (isForeignKeyViolation(err)) throw Errors.notFound('Tag not found');
    throw err;
  }
}

export async function removeContactTag(businessId: string, tagId: string) {
  await assertContact(businessId);
  await exec('delete from wacrm_business_tag where business_id = $1 and tag_id = $2', [businessId, tagId]);
  await touchConversation(businessId);
  return { ok: true };
}

/** A store's conversation row changed (tags, notes): bump it so `/events` hands it out again. */
export async function touchConversation(businessId: string): Promise<void> {
  await exec('update wacrm_conversation set updated_at = now() where business_id = $1', [businessId]);
}

// ---- custom fields --------------------------------------------------------------------------------

interface FieldRow {
  id: string;
  field_name: string;
  field_type: string;
  field_options: Record<string, unknown> | null;
  created_at: Date;
}

const fieldDto = (r: FieldRow) => ({
  id: r.id,
  user_id: '',
  account_id: WACRM_ACCOUNT_ID,
  field_name: r.field_name,
  field_type: r.field_type,
  field_options: r.field_options ?? undefined,
  created_at: r.created_at.toISOString(),
});

export async function listCustomFields() {
  return (
    await many<FieldRow>('select id, field_name, field_type, field_options, created_at from wacrm_custom_field order by lower(field_name), id')
  ).map(fieldDto);
}

export async function createCustomField(input: { field_name: string; field_type?: string; field_options?: unknown }) {
  try {
    const row = await one<FieldRow>(
      `insert into wacrm_custom_field (field_name, field_type, field_options) values ($1, coalesce($2, 'text'), $3)
       returning id, field_name, field_type, field_options, created_at`,
      [input.field_name, input.field_type ?? null, input.field_options === undefined ? null : JSON.stringify(input.field_options)],
    );
    return fieldDto(row!);
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.conflict('FIELD_EXISTS', 'A field with this name already exists');
    throw err;
  }
}

export async function updateCustomField(id: string, input: { field_name?: string; field_type?: string; field_options?: unknown }) {
  try {
    const row = await one<FieldRow>(
      `update wacrm_custom_field
          set field_name = coalesce($2, field_name), field_type = coalesce($3, field_type),
              field_options = case when $5 then $4::jsonb else field_options end, updated_at = now()
        where id = $1 returning id, field_name, field_type, field_options, created_at`,
      [
        id,
        input.field_name ?? null,
        input.field_type ?? null,
        input.field_options === undefined ? null : JSON.stringify(input.field_options),
        input.field_options !== undefined,
      ],
    );
    if (!row) throw Errors.notFound('Field not found');
    return fieldDto(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw Errors.conflict('FIELD_EXISTS', 'A field with this name already exists');
    throw err;
  }
}

export async function deleteCustomField(id: string) {
  if (!(await exec('delete from wacrm_custom_field where id = $1', [id]))) throw Errors.notFound('Field not found');
  return { ok: true };
}

export async function contactCustomValues(businessId: string) {
  await assertContact(businessId);
  const rows = await many<{ id: string; custom_field_id: string; value: string | null }>(
    'select id, custom_field_id, value from wacrm_custom_value where business_id = $1',
    [businessId],
  );
  return rows.map((r) => ({ id: r.id, contact_id: businessId, custom_field_id: r.custom_field_id, value: r.value ?? undefined }));
}

/** Saves the Custom tab in one go: a blank value removes that field's value, as the CRM did. */
export async function saveContactCustomValues(businessId: string, values: { custom_field_id: string; value: string | null }[]) {
  await assertContact(businessId);
  try {
    await transaction(async (client) => {
      for (const v of values) {
        const value = (v.value ?? '').trim();
        if (!value) {
          await client.query('delete from wacrm_custom_value where business_id = $1 and custom_field_id = $2', [businessId, v.custom_field_id]);
        } else {
          await client.query(
            `insert into wacrm_custom_value (business_id, custom_field_id, value) values ($1, $2, $3)
             on conflict (business_id, custom_field_id) do update set value = excluded.value, updated_at = now()`,
            [businessId, v.custom_field_id, value],
          );
        }
      }
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) throw Errors.notFound('Field not found');
    throw err;
  }
  return contactCustomValues(businessId);
}

// ---- notes ----------------------------------------------------------------------------------------

interface NoteRow {
  id: string;
  business_id: string;
  admin_id: string | null;
  note_text: string;
  created_at: Date;
  author_name: string | null;
}

const noteDto = (r: NoteRow) => ({
  id: r.id,
  contact_id: r.business_id,
  user_id: r.admin_id ?? '',
  note_text: r.note_text,
  created_at: r.created_at.toISOString(),
  author_name: r.author_name,
});

export async function listNotes(businessId: string) {
  await assertContact(businessId);
  return (
    await many<NoteRow>(
      `select n.id, n.business_id, n.admin_id, n.note_text, n.created_at, a.name as author_name
         from wacrm_note n left join admins a on a.id = n.admin_id
        where n.business_id = $1 order by n.created_at desc, n.id`,
      [businessId],
    )
  ).map(noteDto);
}

export async function addNote(adminId: string, businessId: string, noteText: string) {
  await assertContact(businessId);
  const row = await one<NoteRow>(
    `insert into wacrm_note (business_id, admin_id, note_text) values ($1, $2, $3)
     returning id, business_id, admin_id, note_text, created_at, (select name from admins where id = $2) as author_name`,
    [businessId, adminId, noteText],
  );
  return noteDto(row!);
}

export async function deleteNote(id: string) {
  if (!(await exec('delete from wacrm_note where id = $1', [id]))) throw Errors.notFound('Note not found');
  return { ok: true };
}

// ---- quick replies --------------------------------------------------------------------------------

interface QuickReplyRow {
  id: string;
  title: string;
  kind: 'text' | 'interactive';
  content_text: string | null;
  interactive_payload: unknown;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const quickReplyDto = (r: QuickReplyRow) => ({
  id: r.id,
  account_id: WACRM_ACCOUNT_ID,
  user_id: r.created_by ?? '',
  title: r.title,
  kind: r.kind,
  content_text: r.content_text,
  interactive_payload: r.interactive_payload ?? null,
  created_at: r.created_at.toISOString(),
  updated_at: iso(r.updated_at),
});

const QR_COLUMNS = 'id, title, kind, content_text, interactive_payload, created_by, created_at, updated_at';

export async function listQuickReplies() {
  return { quick_replies: (await many<QuickReplyRow>(`select ${QR_COLUMNS} from wacrm_quick_reply order by created_at desc, id`)).map(quickReplyDto) };
}

type QuickReplyInput = { title?: unknown; kind?: unknown; content_text?: unknown; interactive_payload?: unknown };

/** The CRM's rules: a title, and either text or a valid interactive payload. */
function checkQuickReply(kind: 'text' | 'interactive', contentText: unknown, payload: unknown): void {
  if (kind === 'interactive') {
    const v = validateInteractivePayload(payload);
    if (!v.ok) throw Errors.validation(v.error);
  } else if (typeof contentText !== 'string' || !contentText.trim()) {
    throw Errors.validation('Quick reply text is required');
  }
}

export async function createQuickReply(adminId: string, body: QuickReplyInput) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) throw Errors.validation('Title is required');
  const kind = body.kind === 'interactive' ? 'interactive' : 'text';
  checkQuickReply(kind, body.content_text, body.interactive_payload);
  const row = await one<QuickReplyRow>(
    `insert into wacrm_quick_reply (title, kind, content_text, interactive_payload, created_by)
     values ($1, $2, $3, $4, $5) returning ${QR_COLUMNS}`,
    [
      title.slice(0, 200),
      kind,
      kind === 'text' ? String(body.content_text) : null,
      kind === 'interactive' ? JSON.stringify(body.interactive_payload) : null,
      adminId,
    ],
  );
  return { quick_reply: quickReplyDto(row!) };
}

/** The CRM's PATCH: change the title, the text, or switch kind (which clears the other content). */
export async function updateQuickReply(id: string, body: QuickReplyInput) {
  const stored = await one<QuickReplyRow>(`select ${QR_COLUMNS} from wacrm_quick_reply where id = $1`, [id]);
  if (!stored) throw Errors.notFound('Quick reply not found');

  let title = stored.title;
  if (typeof body.title === 'string') {
    title = body.title.trim();
    if (!title) throw Errors.validation('Title cannot be empty');
  }
  let kind = stored.kind;
  let contentText: unknown = stored.content_text;
  let payload: unknown = stored.interactive_payload;
  if ('kind' in body) {
    if (body.kind !== 'text' && body.kind !== 'interactive') throw Errors.validation('Kind must be text or interactive');
    kind = body.kind;
    if (kind === 'interactive') {
      payload = body.interactive_payload;
      contentText = null;
    } else {
      contentText = body.content_text;
      payload = null;
    }
  } else {
    if ('content_text' in body) contentText = body.content_text ?? null;
    if ('interactive_payload' in body) payload = body.interactive_payload ?? null;
  }
  checkQuickReply(kind, contentText, payload);

  await exec(
    `update wacrm_quick_reply set title = $2, kind = $3, content_text = $4, interactive_payload = $5, updated_at = now() where id = $1`,
    [id, title.slice(0, 200), kind, kind === 'text' ? String(contentText) : null, kind === 'interactive' ? JSON.stringify(payload) : null],
  );
  return { ok: true };
}

export async function deleteQuickReply(id: string) {
  if (!(await exec('delete from wacrm_quick_reply where id = $1', [id]))) throw Errors.notFound('Quick reply not found');
  return { ok: true };
}
