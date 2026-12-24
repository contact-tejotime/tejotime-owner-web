import type { PoolClient } from 'pg';
import { env, whatsappCountryCodes } from '../../config/env';
import { exec, many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { marketingSendingReady, uploadWhatsAppMedia } from '../../integrations/whatsapp';
import { plainErrorReason } from '../../lib/whatsapp-errors';
import { costCategory, costOfCounts, costOfPhones, marketCaseSql, marketFor } from '../../lib/whatsapp-cost';
import { recipientDigits, recipientProblem, storePageUrl } from '../../lib/whatsapp-marketing-render';
import {
  buildSendComponents,
  isMediaHeaderKind,
  sendParamsFor,
  slotLabel,
  templateVariableSlots,
  type TemplateSlot,
} from '../../lib/wacrm-templates';
import {
  broadcastStatus,
  needsTypedFallback,
  normalizeTypedNumber,
  recipientStatus,
  resolveVariables,
  STORE_DETAIL_FIELDS,
  LEGACY_DETAIL_FIELDS,
  type AudienceConfig,
  type BatchStatus,
  type RecipientStatus,
  type VariableMapping,
} from '../../lib/wacrm-broadcast';
import {
  STORE_SELECT,
  countExclusions,
  judge,
  storesByIds,
  toStore,
  type ExclusionReason,
  type Judged,
  type StoreRow,
} from '../whatsapp-marketing/audience';
import { pokeMarketingWorker } from '../whatsapp-marketing/marketing-worker';
import { DEMO_PHONES, contactsByIds, likePattern } from './contacts.service';
import { OWN_MEDIA_PREFIX, findTemplateForSend, loadHeaderFile, templateForSend, type TemplateRow } from './templates.service';

/**
 * WACRM broadcasts (docs/wacrm.md "Broadcasts"). A broadcast IS a WhatsApp Messaging batch with
 * `source = 'wacrm'`, and each recipient a `whatsapp_message` row, so it is sent by the same
 * background sender (~1 a second, resumes after a restart, never sends a row twice), takes its
 * statuses from the same webhook, and leaves out the same stores (audience.ts: opted out, invalid,
 * another country, a number already in the batch). The CRM sent from a loop in the browser tab.
 *
 * The rule the background sender depends on: a draft has NO message rows, and a broadcast becomes
 * 'sending' in the same transaction that inserts them (marketing-worker.ts finishBatchIfDone would
 * otherwise complete it as empty).
 *
 * Every message is rendered when the broadcast is sent: the values for each store are resolved
 * then (the CRM's rule — the queue sends exactly what was resolved), and a media header is uploaded
 * to Meta ONCE and sent by id, because a signed link would expire long before a big batch ends.
 */

/** Like WhatsApp Messaging: more stores than this is refused. The platform has hundreds. */
const MAX_STORES = 5000;

/** What a placeholder may use: the offered Store Details, plus the old keys a saved draft may hold. */
const FIELD_SOURCES: ReadonlySet<string> = new Set([...STORE_DETAIL_FIELDS, ...LEGACY_DETAIL_FIELDS]);

function serverTestTo(): string | null {
  return env.WHATSAPP_TEST_TO.replace(/\D/g, '') || null;
}

export function assertSendingReady(): void {
  if (!marketingSendingReady()) {
    throw Errors.conflict(
      'WHATSAPP_NOT_CONFIGURED',
      'WhatsApp is not set up on this server: WHATSAPP_ACCESS_TOKEN and a phone number ID are needed.',
    );
  }
}

// ---- The audience ---------------------------------------------------------------------------------

/**
 * The CRM's audience over stores: everyone, stores with ANY of the tags, or a custom field that
 * is / is not / contains a value; minus stores with any excluded tag. `is_not` matches only stores
 * that have a value (the CRM's `neq` never matched a missing one). Demo stores are never contacts.
 */
export async function audienceRows(cfg: AudienceConfig): Promise<{ rows: StoreRow[]; truncated: boolean }> {
  const params: unknown[] = [DEMO_PHONES];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const clauses = [`not (coalesce(b.phone_full, '') = any($1::text[]))`, `coalesce(b.slug, '') <> 'demo-store'`];
  if (cfg.type === 'tags') {
    clauses.push(
      cfg.tagIds?.length
        ? `exists (select 1 from wacrm_business_tag bt where bt.business_id = b.id and bt.tag_id = any(${p(cfg.tagIds)}::uuid[]))`
        : 'false',
    );
  } else if (cfg.type === 'custom_field') {
    const cf = cfg.customField;
    if (!cf) clauses.push('false');
    else {
      const match =
        cf.operator === 'is'
          ? `v.value = ${p(cf.value)}`
          : cf.operator === 'is_not'
            ? `v.value <> ${p(cf.value)}`
            : `v.value ilike ${p(likePattern(cf.value))}`;
      clauses.push(
        `exists (select 1 from wacrm_custom_value v where v.business_id = b.id and v.custom_field_id = ${p(cf.fieldId)} and ${match})`,
      );
    }
  }
  if (cfg.excludeTagIds?.length) {
    clauses.push(
      `not exists (select 1 from wacrm_business_tag xt where xt.business_id = b.id and xt.tag_id = any(${p(cfg.excludeTagIds)}::uuid[]))`,
    );
  }
  // The stores ticked in the wizard's list. In SQL, not after the LIMIT, so a pick is exact
  // however many stores the rest matches. An empty list is no store at all, never "everyone".
  if (cfg.contactIds) {
    clauses.push(cfg.contactIds.length ? `b.id = any(${p(cfg.contactIds)}::uuid[])` : 'false');
  }
  const rows = await many<StoreRow>(
    `${STORE_SELECT} where ${clauses.join(' and ')} order by b.created_at, b.id limit ${MAX_STORES + 1}`,
    params,
  );
  return { rows: rows.slice(0, MAX_STORES), truncated: rows.length > MAX_STORES };
}

// ---- Typed numbers (2026-12-10) ---------------------------------------------------------------------

/**
 * What happens to one typed number (the wizard lists it under the box):
 *   ok             it gets the broadcast, as a prospect (`wacrm_prospect`, migration 0054)
 *   store          it is a store's WhatsApp number, so the store gets it, with its own details
 *   invalid        not a phone number WhatsApp can take, or marked invalid before
 *   other_country  outside WHATSAPP_COUNTRY_CODES
 *   opted_out      it said Stop before (as a prospect, or as the store it is)
 *   duplicate      typed twice
 */
export type TypedStatus = 'ok' | 'store' | 'invalid' | 'other_country' | 'opted_out' | 'duplicate';

export interface TypedVerdict {
  /** As typed. */
  input: string;
  /** Digits with the country code; null when there were none. */
  phone: string | null;
  status: TypedStatus;
  /** Set when the number is a store's: that store, which is sent to (or left out) as a store. */
  storeId?: string;
  storeName?: string;
}

interface TypedAudience {
  verdicts: TypedVerdict[];
  /** The stores some typed numbers are, to be judged with the rest of the audience. */
  storeRows: StoreRow[];
  /** The prospects' numbers that get the broadcast. */
  phones: string[];
}

/**
 * The typed numbers, judged: normalised (a bare 10-digit number gets the first of
 * WHATSAPP_COUNTRY_CODES), checked like a store's number, de-duplicated, then matched to stores
 * (demo stores are never contacts) and to what earlier broadcasts learnt about each prospect.
 */
async function typedAudience(cfg: AudienceConfig): Promise<TypedAudience> {
  const typed = cfg.typedNumbers ?? [];
  if (typed.length === 0) return { verdicts: [], storeRows: [], phones: [] };
  const defaultCode = whatsappCountryCodes[0] ?? '91';
  const seen = new Set<string>();
  const verdicts: TypedVerdict[] = typed.map((input) => {
    const phone = normalizeTypedNumber(input, defaultCode);
    const problem = recipientProblem(phone, whatsappCountryCodes);
    if (problem) return { input, phone: phone || null, status: problem };
    if (seen.has(phone)) return { input, phone, status: 'duplicate' };
    seen.add(phone);
    return { input, phone, status: 'ok' };
  });
  const candidates = [...seen];
  if (candidates.length === 0) return { verdicts, storeRows: [], phones: [] };

  const storeRows = await many<StoreRow>(
    `${STORE_SELECT}
      where coalesce(nullif(b.whatsapp_phone, ''), b.phone_full) = any($2::text[])
        and not (coalesce(b.phone_full, '') = any($1::text[])) and coalesce(b.slug, '') <> 'demo-store'
      order by b.created_at, b.id`,
    [DEMO_PHONES, candidates],
  );
  // Several stores can share one number: the oldest names it (judge() keeps the oldest too).
  const storeByPhone = new Map<string, StoreRow>();
  for (const r of storeRows) {
    const digits = recipientDigits(toStore(r));
    if (!storeByPhone.has(digits)) storeByPhone.set(digits, r);
  }
  const unknown = candidates.filter((c) => !storeByPhone.has(c));
  const prospects = unknown.length
    ? await many<{ phone: string; opted_out: boolean; invalid: boolean }>(
        'select phone, opted_out, invalid from wacrm_prospect where phone = any($1::text[])',
        [unknown],
      )
    : [];
  const known = new Map(prospects.map((p) => [p.phone, p]));

  const phones: string[] = [];
  for (const v of verdicts) {
    if (v.status !== 'ok' || !v.phone) continue;
    const store = storeByPhone.get(v.phone);
    if (store) {
      v.status = 'store';
      v.storeId = store.id;
      v.storeName = store.name?.trim() || 'Unnamed store';
      continue;
    }
    const p = known.get(v.phone);
    if (p?.opted_out) v.status = 'opted_out';
    else if (p?.invalid) v.status = 'invalid';
    else phones.push(v.phone);
  }
  return { verdicts, storeRows, phones };
}

/** The audience's stores plus the stores typed numbers turned out to be, each once. */
function withTypedStores(rows: StoreRow[], typed: TypedAudience): StoreRow[] {
  if (typed.storeRows.length === 0) return rows;
  const ids = new Set(rows.map((r) => r.id));
  return [...rows, ...typed.storeRows.filter((r) => !ids.has(r.id))];
}

/**
 * A typed number that is a store shares the store's fate: opted out, invalid... as judged with
 * the rest of the audience. 'duplicate' is not passed on: the number still gets the broadcast,
 * through the store that shares it.
 */
function settleTypedStores(typed: TypedAudience, items: Judged[]): void {
  if (typed.storeRows.length === 0) return;
  const byId = new Map(items.map((i) => [i.row.id, i]));
  for (const v of typed.verdicts) {
    if (!v.storeId) continue;
    const ex = byId.get(v.storeId)?.exclusion;
    if (ex && ex !== 'duplicate') v.status = ex === 'demo' ? 'invalid' : ex;
  }
}

/** The stores' exclusions plus the typed numbers' (a typed store is already counted as a store). */
function allExclusions(items: Judged[], typed: TypedAudience): Record<ExclusionReason, number> {
  const counts = countExclusions(items);
  for (const v of typed.verdicts) {
    if (v.storeId || v.status === 'ok' || v.status === 'store') continue;
    counts[v.status] += 1;
  }
  return counts;
}

/** Everything the audience could reach: its stores (judged) and the typed numbers that are not stores. */
function matchedCount(items: Judged[], typed: TypedAudience): number {
  return items.length + typed.verdicts.filter((v) => !v.storeId).length;
}

/** One row of the wizard's store list. `exclusion` set = it can't be messaged, and why. */
export interface AudienceStore {
  id: string;
  name: string;
  phone: string | null;
  city: string | null;
  area: string | null;
  exclusion: ExclusionReason | null;
}

/**
 * The wizard's reach estimate: who would get it, and why the rest would not. With `withStores`,
 * also every store the audience matches WITHOUT its `contactIds`, so the list can show the
 * stores left unticked. Each is judged with all of them, so a "duplicate" is the same store the
 * send would leave out when everything is ticked.
 *
 * With `templateId`, also what Meta would charge if every message were delivered (the Send step's
 * cost, docs/wacrm.md §8): by each store's country and the template's category, plus GST. In test
 * mode every message goes to WHATSAPP_TEST_TO, so that number's country is the one priced. A
 * template that is gone is no cost, not an error: the estimate is only a guide.
 */
export async function previewAudience(cfg: AudienceConfig, opts: { withStores?: boolean; templateId?: string } = {}) {
  const [{ rows, truncated }, typed] = await Promise.all([audienceRows(cfg), typedAudience(cfg)]);
  const items = judge(withTypedStores(rows, typed));
  settleTypedStores(typed, items);
  const recipients = items.filter((i) => !i.exclusion);
  const count = recipients.length + typed.phones.length;
  const template = opts.templateId
    ? await one<{ category: string }>('select category from wacrm_template where id = $1', [opts.templateId])
    : null;
  const testTo = serverTestTo();
  const phones = [...recipients.map((r) => r.phone ?? ''), ...typed.phones];
  const preview = {
    count,
    matched: matchedCount(items, typed),
    excluded: allExclusions(items, typed),
    truncated: truncated || count > MAX_STORES,
    ...(opts.templateId
      ? {
          cost: template ? costOfPhones(costCategory(template.category), phones.map((p) => testTo ?? p), 'estimate') : null,
        }
      : {}),
    // Only when numbers were typed: the wizard lists what happens to each.
    ...(cfg.typedNumbers ? { typed: typed.verdicts } : {}),
  };
  if (!opts.withStores) return preview;
  const listed = cfg.contactIds ? judge((await audienceRows({ ...cfg, contactIds: undefined })).rows) : items;
  const stores: AudienceStore[] = listed
    .map(({ row, phone, exclusion }) => ({
      id: row.id,
      name: row.name?.trim() || 'Unnamed store',
      phone: phone ? `+${phone}` : null,
      city: row.city,
      area: row.area,
      exclusion,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  return { ...preview, stores };
}

async function resolveRecipients(cfg: AudienceConfig) {
  const [{ rows, truncated }, typed] = await Promise.all([audienceRows(cfg), typedAudience(cfg)]);
  if (truncated) {
    throw Errors.conflict('AUDIENCE_TOO_LARGE', `More than ${MAX_STORES.toLocaleString('en-US')} stores match. Narrow the audience.`);
  }
  const items = judge(withTypedStores(rows, typed));
  settleTypedStores(typed, items);
  const recipients = items.filter((i) => !i.exclusion);
  const total = recipients.length + typed.phones.length;
  if (total > MAX_STORES) {
    throw Errors.conflict('AUDIENCE_TOO_LARGE', `More than ${MAX_STORES.toLocaleString('en-US')} recipients. Narrow the audience.`);
  }
  if (total === 0) {
    throw Errors.conflict(
      'EMPTY_AUDIENCE',
      cfg.typedNumbers?.length
        ? 'None of the stores or typed numbers in this audience can be messaged.'
        : 'None of the stores in this audience can be messaged.',
    );
  }
  return { items, recipients, typed, matched: matchedCount(items, typed) };
}

// ---- The template, its values and its header --------------------------------------------------------

export async function templateById(id: string): Promise<TemplateRow> {
  const row = await one<TemplateRow>('select * from wacrm_template where id = $1', [id]);
  if (!row) throw Errors.notFound('Template not found. Sync templates and choose it again.');
  return row;
}

export function assertApproved(t: TemplateRow): void {
  if (t.status !== 'APPROVED') {
    throw Errors.conflict(
      'TEMPLATE_NOT_APPROVED',
      `"${t.name}" is ${t.status.toLowerCase()} on Meta: only an approved template can be sent.`,
    );
  }
}

/**
 * Every placeholder needs a value or a source (the CRM's wizard blocks Next until it has one), a
 * contact field must be one the contact card has, and a custom field must still exist. Since
 * 2026-12-24 "every placeholder" is every slot of the template — the text header's variable, the
 * body's and each URL button's (templateVariableSlots) — not the body's alone, which left a template
 * with {{1}} in its button unsendable from the wizards. Returns the slots, in send order.
 */
export async function checkVariables(
  template: TemplateRow,
  variables: Record<string, VariableMapping>,
  hasTyped = false,
): Promise<TemplateSlot[]> {
  const slots = templateVariableSlots(template);
  const mapping = (s: TemplateSlot) => variables[s.key];
  const unmapped = slots.filter((s) => !mapping(s) || !mapping(s).value.trim());
  if (unmapped.length) {
    throw Errors.validation(`Give every placeholder a value before sending: ${unmapped.map(slotLabel).join(', ')}.`);
  }
  for (const s of slots) {
    const v = mapping(s);
    if (v.type === 'field' && !FIELD_SOURCES.has(v.value)) {
      throw Errors.validation(
        `${slotLabel(s)} uses "${v.value}", which is not a store detail (${STORE_DETAIL_FIELDS.join(', ')}).`,
      );
    }
  }
  const fieldIds = [...new Set(slots.map(mapping).filter((v) => v.type === 'custom_field').map((v) => v.value))];
  if (fieldIds.length) {
    const found = await many<{ id: string }>('select id from wacrm_custom_field where id::text = any($1::text[])', [fieldIds]);
    const known = new Set(found.map((f) => f.id));
    const gone = slots.filter((s) => mapping(s).type === 'custom_field' && !known.has(mapping(s).value));
    if (gone.length) {
      throw Errors.validation(`The custom field behind ${gone.map(slotLabel).join(', ')} was deleted. Choose another source.`);
    }
  }
  // A typed number has no store behind it: a store detail it can't fill needs a value of its own.
  if (hasTyped) {
    const bare = slots.filter((s) => needsTypedFallback(mapping(s)) && !mapping(s).fallback?.trim());
    if (bare.length) {
      throw Errors.validation(
        `Typed numbers have no store details: give ${bare.map(slotLabel).join(', ')} a value for typed numbers.`,
      );
    }
  }
  return slots;
}

/** The header file a send uses: the one given (ours or a public link), else the template's sample. '' for none. */
export function headerSource(template: TemplateRow, source: string | null | undefined): string {
  return source?.trim() || (template.header_media_key ? `${OWN_MEDIA_PREFIX}${template.header_media_key}` : '');
}

/** The bucket key behind one of our own `/api/wacrm/media/<key>` paths; null for a public link. */
export function ownMediaKey(source: string): string | null {
  return source.startsWith(OWN_MEDIA_PREFIX) ? decodeURIComponent(source.slice(OWN_MEDIA_PREFIX.length)) : null;
}

/**
 * A media header's file, uploaded to Meta once for the whole broadcast. The source is the file the
 * wizard sent (our own upload or a public link), else the template's own sample.
 */
export async function prepareHeader(template: TemplateRow, source: string | null | undefined): Promise<{ key: string | null; mediaId?: string }> {
  const kind = template.header_type;
  if (!isMediaHeaderKind(kind)) return { key: null };
  const src = headerSource(template, source);
  if (!src) throw Errors.validation(`This template has ${kind === 'image' ? 'an image' : `a ${kind}`} header: add the file to send with it.`);
  const file = await loadHeaderFile(kind, src, 'outbound');
  const upload = await uploadWhatsAppMedia({ bytes: file.bytes, mimeType: file.mime, filename: `header.${file.ext}` });
  if (!upload.ok) {
    if (upload.reason === 'disabled') assertSendingReady();
    if (upload.reason === 'network') throw new AppError(502, 'META_UNREACHABLE', 'Could not reach WhatsApp to upload the header. Nothing was sent. Try again.');
    throw headerUploadError(upload);
  }
  return { key: file.key, mediaId: upload.id };
}

/**
 * Meta's refusal of a header upload, in words that say whose side it is on. "WhatsApp refused the
 * header file: Something went wrong" (all the page said on 2026-12-14) read like a bad file, when
 * Meta was failing every upload, even a 1×1 test picture, with HTTP 500 #131000.
 */
export function headerUploadError(upload: { status?: number; metaCode?: number; message?: string; trace?: string }): AppError {
  const meta = upload.metaCode !== undefined ? `Meta error ${upload.metaCode}` : 'Meta';
  const said = upload.message ? `${meta}: ${upload.message}` : meta;
  const theirSide = (upload.status !== undefined && upload.status >= 500) || upload.metaCode === 131000;
  const message = theirSide
    ? `WhatsApp could not take the header file just now (${said}). The problem is on WhatsApp's side and nothing was sent. Try again later.`
    : `WhatsApp refused the header file (${said}). Nothing was sent.`;
  const details = upload.trace ? [{ field: 'fbtrace_id', rule: upload.trace, message: "Meta's trace id, for its support" }] : undefined;
  return new AppError(502, 'META_REFUSED', message, details);
}

/** `<PUBLIC_WEB_URL>/<phone>/r`, the review short link (as sms-dispatch.ts builds it for customers). */
function reviewShortLink(phoneFull: string | null): string {
  const base = env.PUBLIC_WEB_URL.replace(/\/+$/, '');
  return phoneFull ? `${base}/${phoneFull}/r` : base;
}

/** custom field id → value, per store. */
async function customValueIndex(businessIds: string[], fieldIds: string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (businessIds.length === 0 || fieldIds.length === 0) return out;
  const rows = await many<{ business_id: string; custom_field_id: string; value: string | null }>(
    `select business_id, custom_field_id, value from wacrm_custom_value
      where business_id = any($1::uuid[]) and custom_field_id::text = any($2::text[])`,
    [businessIds, fieldIds],
  );
  for (const r of rows) {
    const m = out.get(r.business_id) ?? new Map<string, string>();
    m.set(r.custom_field_id, r.value ?? '');
    out.set(r.business_id, m);
  }
  return out;
}

export interface Rendered {
  /** null for a typed number (a prospect): insertMessages finds or makes its wacrm_prospect. */
  business_id: string | null;
  phone: string;
  components: unknown[];
}

/**
 * Each recipient's message, rendered now: the queue sends exactly this. Typed numbers come last.
 * `slots` are checkVariables' (the header's, the body's and the URL buttons' variables, in send
 * order): each store's values are resolved slot by slot and then sorted into the header text, the
 * body values and the button parameters (sendParamsFor).
 */
export async function renderMessages(
  template: TemplateRow,
  variables: Record<string, VariableMapping>,
  slots: TemplateSlot[],
  recipients: Judged[],
  headerMediaId: string | undefined,
  typedPhones: string[] = [],
): Promise<Rendered[]> {
  const ids = recipients.map((r) => r.row.id);
  const keys = slots.map((s) => s.key);
  const fieldIds = [...new Set(keys.map((k) => variables[k]).filter((v) => v?.type === 'custom_field').map((v) => v.value))];
  const [contacts, custom, forSend] = await Promise.all([contactsByIds(ids), customValueIndex(ids, fieldIds), templateForSend(template)]);
  try {
    const stores: Rendered[] = recipients.map((r) => {
      const c = contacts.get(r.row.id);
      const values = resolveVariables(
        variables,
        {
          name: c?.name ?? r.row.name ?? '',
          phone: c?.phone ?? `+${r.phone}`,
          email: c?.email ?? null,
          company: c?.company ?? r.row.name,
          city: r.row.city,
          area: r.row.area,
          category: r.row.category,
          // The store's web address is its own number (phone_full), never the WhatsApp override.
          pageUrl: storePageUrl({ phoneFull: r.row.phone_full }, template.name, env.PUBLIC_WEB_URL),
          // Its Google review link; a store without one gets the review short link the customer
          // review message uses (frontend app/[phone]/r): it opens the store's page until a Google
          // link is set and Google from then on, and it is never blank, which Meta would refuse.
          reviewUrl: c?.store.google_review_url?.trim() || reviewShortLink(r.row.phone_full),
          // The number alone, for a URL button's {{1}} (the page link is <PUBLIC_WEB_URL>/<number>).
          storeNumber: r.row.phone_full,
        },
        custom.get(r.row.id),
        keys,
      );
      return {
        business_id: r.row.id,
        phone: r.phone,
        components: buildSendComponents(forSend, { ...sendParamsFor(slots, values), headerMediaId }),
      };
    });
    const typed: Rendered[] = typedPhones.map((phone) => ({
      business_id: null,
      phone,
      components: buildSendComponents(forSend, {
        ...sendParamsFor(
          slots,
          resolveVariables(variables, { typed: true, name: '', phone: `+${phone}`, email: null, company: null }, undefined, keys),
        ),
        headerMediaId,
      }),
    }));
    return [...stores, ...typed];
  } catch (e) {
    // The same for every store: a slot whose value came out empty (the send builder refuses an
    // empty header text or URL button value, which Meta would too).
    throw Errors.validation(e instanceof Error ? e.message : 'This template needs values the broadcast cannot fill.');
  }
}

async function insertMessages(
  client: PoolClient,
  batchId: string,
  template: TemplateRow,
  messages: Rendered[],
  adminId: string | null,
): Promise<void> {
  // A typed number is remembered as a prospect the first time it is sent to, so a Stop it replies
  // with holds for every later broadcast.
  const typedPhones = messages.filter((m) => m.business_id === null).map((m) => m.phone);
  if (typedPhones.length) {
    await client.query(
      `insert into wacrm_prospect (phone, created_by)
       select p, $2 from unnest($1::text[]) as p
       on conflict (phone) do nothing`,
      [typedPhones, adminId],
    );
  }
  await client.query(
    `insert into whatsapp_message (batch_id, business_id, prospect_id, phone, template_name, language, components)
     select $1, x.business_id, p.id, x.phone, $2, $3, x.components
       from jsonb_to_recordset($4::jsonb) as x(business_id uuid, phone text, components jsonb)
       left join wacrm_prospect p on x.business_id is null and p.phone = x.phone`,
    [batchId, template.name, template.language, JSON.stringify(messages)],
  );
}

// ---- Reading ---------------------------------------------------------------------------------------

interface BroadcastRow {
  id: string;
  created_by: string | null;
  created_by_name: string | null;
  name: string | null;
  template_id: string | null;
  template_name: string;
  template_language: string | null;
  template_variables: Record<string, VariableMapping> | null;
  filters_used: {
    audience?: AudienceConfig;
    headerMediaUrl?: string;
    excluded?: Record<string, number>;
    matched?: number;
    /** The template's category when it was sent (what Meta priced it as); older sends lack it. */
    category?: string;
  } | null;
  header_media_key: string | null;
  scheduled_at: Date | null;
  status: BatchStatus;
  total: number;
  test_to: string | null;
  created_at: Date;
  finished_at: Date | null;
  pending: string;
  sent: string;
  delivered: string;
  read: string;
  replied: string;
  failed: string;
  skipped: string;
  /** The template's category now, for a broadcast sent before `filters_used.category` was kept. */
  template_category: string | null;
  /** Delivered messages by Meta market id ('' = a country with no rate). */
  delivered_by_market: Record<string, number> | null;
}

/** Counts are a funnel, like the CRM's: a read message was also delivered and sent. */
const BROADCAST_SELECT = `
  select b.id, b.created_by, a.name as created_by_name, b.name, b.template_id, b.template_name, b.template_language,
         b.template_variables, b.filters_used, b.header_media_key, b.scheduled_at, b.status, b.total, b.test_to,
         b.created_at, b.finished_at,
         count(m.id) filter (where m.status in ('queued', 'sending')) as pending,
         count(m.id) filter (where m.status in ('sent', 'delivered', 'read', 'replied')) as sent,
         count(m.id) filter (where m.status in ('delivered', 'read', 'replied')) as delivered,
         count(m.id) filter (where m.status in ('read', 'replied')) as read,
         count(m.id) filter (where m.status = 'replied') as replied,
         count(m.id) filter (where m.status = 'failed') as failed,
         count(m.id) filter (where m.status in ('skipped', 'cancelled')) as skipped,
         t.category as template_category,
         -- Meta charges per delivered message, by the number's country: the history's cost.
         (select coalesce(jsonb_object_agg(x.market, x.n), '{}'::jsonb)
            from (select ${marketCaseSql('d')} as market, count(*)::int as n
                    from whatsapp_message d
                   where d.batch_id = b.id and d.status in ('delivered', 'read', 'replied')
                   group by 1) x) as delivered_by_market
    from whatsapp_batch b
    left join admins a on a.id = b.created_by
    left join wacrm_template t on t.id = b.template_id
    left join whatsapp_message m on m.batch_id = b.id`;

/**
 * What Meta has charged for a broadcast so far: its DELIVERED messages, by country, at the
 * category it was sent as, plus GST. None for a draft. A test-mode broadcast went to the test
 * number, so all of it is priced at that number's country.
 */
function broadcastCost(r: BroadcastRow) {
  if (r.status === 'draft' || r.status === 'scheduled') return null;
  const category = costCategory(r.filters_used?.category ?? r.template_category);
  const byMarket = r.delivered_by_market ?? {};
  if (r.test_to) {
    const delivered = Object.values(byMarket).reduce((sum, v) => sum + (Number(v) || 0), 0);
    return costOfCounts(category, { [marketFor(r.test_to)?.id ?? '']: delivered }, 'delivered');
  }
  return costOfCounts(category, byMarket, 'delivered');
}

/** The CRM's Broadcast, plus what WACRM adds (pending/skipped counts, exclusions, test mode, cost). */
function broadcastDto(r: BroadcastRow) {
  const n = (v: string) => Number(v) || 0;
  const failed = n(r.failed);
  return {
    id: r.id,
    user_id: r.created_by,
    created_by_name: r.created_by_name,
    name: r.name ?? r.template_name,
    template_id: r.template_id,
    template_name: r.template_name,
    template_language: r.template_language ?? 'en_US',
    template_variables: r.template_variables ?? {},
    audience_filter: r.filters_used?.audience ?? { type: 'all' },
    header_media_url: r.header_media_key ? `${OWN_MEDIA_PREFIX}${r.header_media_key}` : (r.filters_used?.headerMediaUrl ?? null),
    scheduled_at: r.scheduled_at,
    status: broadcastStatus(r.status, { total: r.total, failed }),
    total_recipients: r.total,
    pending_count: n(r.pending),
    sent_count: n(r.sent),
    delivered_count: n(r.delivered),
    read_count: n(r.read),
    replied_count: n(r.replied),
    failed_count: failed,
    skipped_count: n(r.skipped),
    /** Stores the audience matched but the send left out, by reason (set when it was sent). */
    excluded: r.filters_used?.excluded ?? null,
    test_mode: Boolean(r.test_to),
    /** Meta's charge for the messages delivered so far, in US dollars with GST (null for a draft). */
    cost: broadcastCost(r),
    /** Why a sending broadcast is not moving, as in WhatsApp Messaging's History. */
    waiting:
      r.status !== 'sending'
        ? null
        : !marketingSendingReady()
          ? ('sending_off' as const)
          : (r.test_to ?? null) !== serverTestTo()
            ? ('other_server' as const)
            : null,
    created_at: r.created_at,
    finished_at: r.finished_at,
  };
}

export type BroadcastDto = ReturnType<typeof broadcastDto>;

async function broadcastRow(id: string): Promise<BroadcastRow> {
  const row = await one<BroadcastRow>(`${BROADCAST_SELECT} where b.id = $1 and b.source = 'wacrm' group by b.id, a.name, t.category`, [id]);
  if (!row) throw Errors.notFound('Broadcast not found');
  return row;
}

export async function getBroadcast(id: string) {
  return { broadcast: broadcastDto(await broadcastRow(id)) };
}

export async function listBroadcasts() {
  const rows = await many<BroadcastRow>(
    `${BROADCAST_SELECT} where b.source = 'wacrm' group by b.id, a.name, t.category order by b.created_at desc limit 500`,
  );
  return { broadcasts: rows.map(broadcastDto) };
}

const RECIPIENT_DB_STATUSES: Record<RecipientStatus, string[]> = {
  pending: ['queued', 'sending'],
  sent: ['sent'],
  delivered: ['delivered'],
  read: ['read'],
  replied: ['replied'],
  failed: ['failed'],
  skipped: ['skipped'],
  cancelled: ['cancelled'],
};

/** The CRM's BroadcastRecipient rows, with the store as `contact`. Newest first, like the CRM. */
export async function listRecipients(id: string, status?: RecipientStatus) {
  await broadcastRow(id);
  const rows = await many<{
    id: string;
    batch_id: string;
    business_id: string | null;
    prospect_id: string | null;
    phone: string;
    status: string;
    error_code: string | null;
    error_message: string | null;
    wamid: string | null;
    reply_text: string | null;
    sent_at: Date | null;
    delivered_at: Date | null;
    read_at: Date | null;
    replied_at: Date | null;
    failed_at: Date | null;
    created_at: Date;
  }>(
    `select id, batch_id, business_id, prospect_id, phone, status, error_code, error_message, wamid, reply_text,
            sent_at, delivered_at, read_at, replied_at, failed_at, created_at
       from whatsapp_message
      where batch_id = $1 ${status ? 'and status = any($2::text[])' : ''}
      order by created_at desc, id`,
    status ? [id, RECIPIENT_DB_STATUSES[status]] : [id],
  );
  const contacts = await contactsByIds([...new Set(rows.map((r) => r.business_id).filter((b): b is string => b !== null))]);
  return {
    recipients: rows.map((r) => ({
      id: r.id,
      broadcast_id: r.batch_id,
      contact_id: r.business_id,
      phone: `+${r.phone}`,
      status: recipientStatus(r.status),
      sent_at: r.sent_at,
      delivered_at: r.delivered_at,
      read_at: r.read_at,
      replied_at: r.replied_at,
      failed_at: r.failed_at,
      reply_text: r.reply_text,
      error_code: r.error_code,
      error_message: r.error_code && (r.status === 'failed' || r.status === 'skipped') ? plainErrorReason(r.error_code, r.error_message) : null,
      whatsapp_message_id: r.wamid,
      created_at: r.created_at,
      /** A number typed into the wizard, not a store: there is no contact behind it. */
      typed_number: r.prospect_id !== null,
      contact: r.business_id ? (contacts.get(r.business_id) ?? null) : null,
    })),
  };
}

// ---- Writing ---------------------------------------------------------------------------------------

export interface BroadcastInput {
  name: string;
  template_id: string;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  headerMediaUrl?: string | null;
  requestId?: string;
}

async function byRequestId(requestId: string | undefined) {
  if (!requestId) return null;
  const existing = await one<{ id: string }>(`select id from whatsapp_batch where request_id = $1 and source = 'wacrm'`, [requestId]);
  return existing ? getBroadcast(existing.id) : null;
}

/** Everything a send needs, worked out before the transaction (the header upload is a Meta call). */
async function prepareSend(template: TemplateRow, input: Pick<BroadcastInput, 'audience' | 'variables' | 'headerMediaUrl'>) {
  assertSendingReady();
  assertApproved(template);
  const keys = await checkVariables(template, input.variables, (input.audience.typedNumbers?.length ?? 0) > 0);
  const { items, recipients, typed, matched } = await resolveRecipients(input.audience);
  const header = await prepareHeader(template, input.headerMediaUrl);
  const messages = await renderMessages(template, input.variables, keys, recipients, header.mediaId, typed.phones);
  return {
    messages,
    headerKey: header.key,
    // The category is kept because Meta prices a message by it, and a template's can change later.
    filtersUsed: { audience: input.audience, matched, excluded: allExclusions(items, typed), category: template.category },
  };
}

/** Save draft: the broadcast as the wizard left it. No recipients, nothing queued. */
export async function saveDraft(adminId: string, input: BroadcastInput) {
  const repeat = await byRequestId(input.requestId);
  if (repeat) return repeat;
  const template = await templateById(input.template_id);
  const header = input.headerMediaUrl?.trim() || null;
  const inserted = await one<{ id: string }>(
    `insert into whatsapp_batch (source, status, name, template_id, template_name, template_language, template_variables,
                                 filters_used, header_media_key, created_by, total, request_id)
     values ('wacrm', 'draft', $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, 0, $9)
     on conflict (request_id) where request_id is not null do nothing
     returning id`,
    [
      input.name,
      template.id,
      template.name,
      template.language,
      JSON.stringify(input.variables),
      // Our own file is kept as a key; a pasted link stays a link until the draft is sent.
      JSON.stringify({ audience: input.audience, ...(header && !header.startsWith(OWN_MEDIA_PREFIX) ? { headerMediaUrl: header } : {}) }),
      header?.startsWith(OWN_MEDIA_PREFIX) ? decodeURIComponent(header.slice(OWN_MEDIA_PREFIX.length)) : null,
      adminId,
      input.requestId ?? null,
    ],
  );
  if (!inserted) return (await byRequestId(input.requestId))!;
  return getBroadcast(inserted.id);
}

/** Send now, from the wizard: the broadcast and its queued messages in one transaction. */
export async function sendNew(adminId: string, input: BroadcastInput) {
  const repeat = await byRequestId(input.requestId);
  if (repeat) return repeat;
  const template = await templateById(input.template_id);
  const prepared = await prepareSend(template, input);
  const batchId = await transaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `insert into whatsapp_batch (source, status, name, template_id, template_name, template_language, template_variables,
                                   filters_used, header_media_key, created_by, total, request_id, test_to)
       values ('wacrm', 'sending', $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)
       on conflict (request_id) where request_id is not null do nothing
       returning id`,
      [
        input.name,
        template.id,
        template.name,
        template.language,
        JSON.stringify(input.variables),
        JSON.stringify(prepared.filtersUsed),
        prepared.headerKey,
        adminId,
        prepared.messages.length,
        input.requestId ?? null,
        serverTestTo(),
      ],
    );
    if (!inserted.rows[0]) {
      // The same Send arrived twice at once: the first one's broadcast is the answer.
      const existing = await client.query<{ id: string }>('select id from whatsapp_batch where request_id = $1', [input.requestId]);
      return existing.rows[0].id;
    }
    await insertMessages(client, inserted.rows[0].id, template, prepared.messages, adminId);
    return inserted.rows[0].id;
  });
  pokeMarketingWorker();
  return getBroadcast(batchId);
}

/** Send a saved draft, with what it was saved with, to the audience as it is NOW. */
export async function sendDraft(id: string) {
  const row = await broadcastRow(id);
  if (row.status !== 'draft' && row.status !== 'scheduled') {
    throw Errors.conflict('BROADCAST_ALREADY_SENT', 'This broadcast has already been sent.');
  }
  const template = row.template_id
    ? await templateById(row.template_id)
    : await findTemplateForSend(row.template_name, row.template_language);
  if (!template) throw Errors.notFound('Template not found. Sync templates and choose it again.');
  const prepared = await prepareSend(template, {
    audience: row.filters_used?.audience ?? { type: 'all' },
    variables: row.template_variables ?? {},
    headerMediaUrl: row.header_media_key ? `${OWN_MEDIA_PREFIX}${row.header_media_key}` : row.filters_used?.headerMediaUrl,
  });
  await transaction(async (client) => {
    const claimed = await client.query<{ id: string }>(
      `update whatsapp_batch
          set status = 'sending', total = $2, test_to = $3, header_media_key = $4, filters_used = $5::jsonb,
              template_id = $6, template_name = $7, template_language = $8
        where id = $1 and source = 'wacrm' and status in ('draft', 'scheduled')
        returning id`,
      [id, prepared.messages.length, serverTestTo(), prepared.headerKey, JSON.stringify(prepared.filtersUsed), template.id, template.name, template.language],
    );
    // Sent by someone else in the meantime: this one's messages must not be queued as well.
    if (!claimed.rows[0]) throw Errors.conflict('BROADCAST_ALREADY_SENT', 'This broadcast has already been sent.');
    await insertMessages(client, id, template, prepared.messages, row.created_by);
  });
  pokeMarketingWorker();
  return getBroadcast(id);
}

/** Stop: what is still queued is cancelled; a message already on its way still goes. */
export async function cancelBroadcast(id: string) {
  await broadcastRow(id);
  await transaction(async (client) => {
    await client.query(
      `update whatsapp_batch set status = 'cancelled', finished_at = now() where id = $1 and source = 'wacrm' and status = 'sending'`,
      [id],
    );
    await client.query(`update whatsapp_message set status = 'cancelled' where batch_id = $1 and status = 'queued'`, [id]);
  });
  return getBroadcast(id);
}

/**
 * The CRM's "Resume" for failures: the failed messages go back in THIS broadcast's queue, re-rendered
 * for each store's current number and values, after the same exclusions as any send (a store that
 * has since opted out is skipped instead). The funnel then counts them where they land.
 */
export async function retryFailed(id: string) {
  const row = await broadcastRow(id);
  if (row.status === 'draft' || row.status === 'scheduled') {
    throw Errors.conflict('BROADCAST_NOT_SENT', 'This broadcast has not been sent yet.');
  }
  const failed = await many<{ id: string; business_id: string | null; prospect_id: string | null }>(
    `select id, business_id, prospect_id from whatsapp_message where batch_id = $1 and status = 'failed' order by created_at, id`,
    [id],
  );
  if (failed.length === 0) throw Errors.conflict('NOTHING_TO_RETRY', 'No message in this broadcast has failed.');
  assertSendingReady();

  const template = row.template_id
    ? await templateById(row.template_id)
    : await findTemplateForSend(row.template_name, row.template_language);
  if (!template) throw Errors.notFound('Template not found. Sync templates and choose it again.');
  assertApproved(template);
  const variables = row.template_variables ?? {};
  const prospectIds = [...new Set(failed.map((f) => f.prospect_id).filter((p): p is string => p !== null))];
  const keys = await checkVariables(template, variables, prospectIds.length > 0);

  const storeIds = [...new Set(failed.map((f) => f.business_id).filter((b): b is string => b !== null))];
  const items = judge(await storesByIds(storeIds));
  const byStore = new Map(items.map((i) => [i.row.id, i]));
  const recipients = items.filter((i) => !i.exclusion);
  // A typed number is left out now if it said Stop, was marked invalid, or no longer passes the
  // country rule, like a store.
  const prospects = prospectIds.length
    ? await many<{ id: string; phone: string; opted_out: boolean; invalid: boolean }>(
        'select id, phone, opted_out, invalid from wacrm_prospect where id = any($1::uuid[])',
        [prospectIds],
      )
    : [];
  const prospectExclusion = (p: (typeof prospects)[number]): string | null =>
    p.opted_out ? 'opted_out' : p.invalid ? 'invalid' : recipientProblem(p.phone, whatsappCountryCodes);
  const byProspect = new Map(prospects.map((p) => [p.id, p]));
  const typedPhones = prospects.filter((p) => !prospectExclusion(p)).map((p) => p.phone);

  const header = recipients.length || typedPhones.length
    ? await prepareHeader(template, row.header_media_key ? `${OWN_MEDIA_PREFIX}${row.header_media_key}` : row.filters_used?.headerMediaUrl)
    : { key: row.header_media_key };
  const all = await renderMessages(template, variables, keys, recipients, header.mediaId, typedPhones);
  const rendered = new Map(all.filter((m) => m.business_id !== null).map((m) => [m.business_id as string, m]));
  const renderedTyped = new Map(all.filter((m) => m.business_id === null).map((m) => [m.phone, m]));

  const requeue: { id: string; phone: string; components: unknown[] }[] = [];
  const skip: { id: string; reason: string }[] = [];
  for (const f of failed) {
    if (f.prospect_id) {
      const p = byProspect.get(f.prospect_id);
      const m = p ? renderedTyped.get(p.phone) : undefined;
      if (m) requeue.push({ id: f.id, phone: m.phone, components: m.components });
      else skip.push({ id: f.id, reason: (p && prospectExclusion(p)) || 'opted_out' });
      continue;
    }
    // One row per store in a batch, so one rendered message per failed row. A store left out now
    // (opted out since, number now shared with another failed store…) is skipped with its reason.
    const m = f.business_id ? rendered.get(f.business_id) : undefined;
    if (m) requeue.push({ id: f.id, phone: m.phone, components: m.components });
    else skip.push({ id: f.id, reason: (f.business_id && byStore.get(f.business_id)?.exclusion) || 'opted_out' });
  }

  await transaction(async (client) => {
    if (requeue.length) {
      await client.query(
        `update whatsapp_message m
            set status = 'queued', phone = x.phone, components = x.components, attempts = 0, wamid = null,
                error_code = null, error_message = null, sent_at = null, delivered_at = null, read_at = null, failed_at = null
           from jsonb_to_recordset($2::jsonb) as x(id uuid, phone text, components jsonb)
          where m.id = x.id and m.batch_id = $1 and m.status = 'failed'`,
        [id, JSON.stringify(requeue)],
      );
      await client.query(
        `update whatsapp_batch set status = 'sending', finished_at = null, test_to = $2, header_media_key = coalesce($3, header_media_key)
          where id = $1`,
        [id, serverTestTo(), header.key],
      );
    }
    if (skip.length) {
      await client.query(
        `update whatsapp_message m set status = 'skipped', error_code = x.reason
           from jsonb_to_recordset($2::jsonb) as x(id uuid, reason text)
          where m.id = x.id and m.batch_id = $1 and m.status = 'failed'`,
        [id, JSON.stringify(skip)],
      );
    }
  });
  if (requeue.length) pokeMarketingWorker();
  return { ...(await getBroadcast(id)), retried: requeue.length, skipped: skip.length };
}

/** Only a draft can be deleted: a sent broadcast's messages are the stores' WhatsApp history. */
export async function deleteBroadcast(id: string) {
  const row = await broadcastRow(id);
  const n = await exec(`delete from whatsapp_batch where id = $1 and source = 'wacrm' and status in ('draft', 'scheduled')`, [id]);
  if (n === 0) {
    throw Errors.conflict(
      'BROADCAST_SENT',
      `"${row.name ?? row.template_name}" has been sent, so it is kept: its messages are part of each store's WhatsApp history.`,
    );
  }
  return { success: true };
}
