import { exec, many, one, transaction } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { contactsByIds, type ContactDto } from './contacts.service';
import { WACRM_ACCOUNT_ID } from './session.service';
import { assertContact, isForeignKeyViolation } from './stores';

/**
 * Pipelines, stages and deals (docs/wacrm.md). A deal is ABOUT a store (`contact_id` = business id)
 * and may point at its conversation.
 *
 * Money: the CRM kept a deal's value as numeric(12,2) in major units. TejoTime keeps money as
 * integers (CLAUDE.md §16), so it is stored as `value_minor` (paise, cents) and the DTO's `value`
 * is converted at the edge, using the currency's own number of decimals.
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** How many minor units a currency has (2 for INR and USD, 0 for JPY), as Intl knows it. */
export function currencyDecimals(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** 1234.5 INR → 123450. Rounds to the currency's precision, so float noise never leaks in. */
export function toMinor(value: number, currency: string): number {
  return Math.round(value * 10 ** currencyDecimals(currency));
}

export function fromMinor(minor: number | string, currency: string): number {
  return Number(minor) / 10 ** currencyDecimals(currency);
}

// ---- pipelines and stages -------------------------------------------------------------------

interface PipelineRow {
  id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}

interface StageRow {
  id: string;
  pipeline_id: string;
  name: string;
  position: number;
  color: string;
  created_at: Date;
}

const pipelineDto = (r: PipelineRow) => ({
  id: r.id,
  user_id: '',
  account_id: WACRM_ACCOUNT_ID,
  name: r.name,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});

export const stageDto = (r: StageRow) => ({
  id: r.id,
  pipeline_id: r.pipeline_id,
  name: r.name,
  position: r.position,
  color: r.color,
  created_at: r.created_at.toISOString(),
});

export async function listPipelines() {
  const rows = await many<PipelineRow>('select * from wacrm_pipeline order by created_at, id');
  return { pipelines: rows.map(pipelineDto) };
}

/** A pipeline, with its first stages when given (the board seeds "Sales" with the CRM's defaults). */
export async function createPipeline(input: { name: string; stages?: { name: string; color?: string; position?: number }[] }) {
  return transaction(async (client) => {
    const pipeline = (await client.query<PipelineRow>('insert into wacrm_pipeline (name) values ($1) returning *', [input.name])).rows[0];
    const stages: StageRow[] = [];
    for (const [i, s] of (input.stages ?? []).entries()) {
      stages.push(
        (
          await client.query<StageRow>(
            `insert into wacrm_stage (pipeline_id, name, color, position) values ($1, $2, coalesce($3, '#6366f1'), $4) returning *`,
            [pipeline.id, s.name, s.color ?? null, s.position ?? i],
          )
        ).rows[0],
      );
    }
    return { pipeline: pipelineDto(pipeline), stages: stages.map(stageDto) };
  });
}

export async function renamePipeline(id: string, name: string) {
  const row = await one<PipelineRow>('update wacrm_pipeline set name = $2, updated_at = now() where id = $1 returning *', [id, name]);
  if (!row) throw Errors.notFound('Pipeline not found');
  return { pipeline: pipelineDto(row) };
}

/** Its stages and deals go with it, as in the CRM. */
export async function deletePipeline(id: string) {
  const deleted = await exec('delete from wacrm_pipeline where id = $1', [id]);
  if (!deleted) throw Errors.notFound('Pipeline not found');
  return { success: true };
}

export async function listStages(pipelineId: string) {
  const rows = await many<StageRow>('select * from wacrm_stage where pipeline_id = $1 order by position, created_at', [pipelineId]);
  return { stages: rows.map(stageDto) };
}

export async function addStage(pipelineId: string, input: { name: string; color?: string; position?: number }) {
  try {
    const row = await one<StageRow>(
      `insert into wacrm_stage (pipeline_id, name, color, position)
       values ($1, $2, coalesce($3, '#6366f1'),
               coalesce($4, (select coalesce(max(position) + 1, 0) from wacrm_stage where pipeline_id = $1)))
       returning *`,
      [pipelineId, input.name, input.color ?? null, input.position ?? null],
    );
    await exec('update wacrm_pipeline set updated_at = now() where id = $1', [pipelineId]);
    return { stage: stageDto(row!) };
  } catch (err) {
    if (isForeignKeyViolation(err)) throw Errors.notFound('Pipeline not found');
    throw err;
  }
}

/** Renames, recolours and re-orders a pipeline's stages in one go (the settings dialog's Save). */
export async function saveStages(pipelineId: string, stages: { id: string; name: string; color: string; position: number }[]) {
  await transaction(async (client) => {
    for (const s of stages) {
      const res = await client.query(
        'update wacrm_stage set name = $3, color = $4, position = $5 where id = $1 and pipeline_id = $2',
        [s.id, pipelineId, s.name, s.color, s.position],
      );
      if (!res.rowCount) throw Errors.notFound('Stage not found');
    }
    await client.query('update wacrm_pipeline set updated_at = now() where id = $1', [pipelineId]);
  });
  return listStages(pipelineId);
}

/** Refused while deals are in it: they must be moved or deleted first (the CRM's rule). */
export async function deleteStage(id: string) {
  const inUse = await one<{ n: number }>('select count(*)::int as n from wacrm_deal where stage_id = $1', [id]);
  if (inUse && inUse.n > 0) {
    throw Errors.conflict('STAGE_HAS_DEALS', 'Move or delete the deals in this stage first');
  }
  try {
    const deleted = await exec('delete from wacrm_stage where id = $1', [id]);
    if (!deleted) throw Errors.notFound('Stage not found');
  } catch (err) {
    // A deal landed in it between the count and the delete.
    if (isForeignKeyViolation(err)) throw Errors.conflict('STAGE_HAS_DEALS', 'Move or delete the deals in this stage first');
    throw err;
  }
  return { success: true };
}

// ---- deals --------------------------------------------------------------------------------------

export interface DealRow {
  id: string;
  pipeline_id: string;
  stage_id: string;
  business_id: string | null;
  conversation_id: string | null;
  title: string;
  value_minor: string;
  currency: string;
  notes: string | null;
  expected_close_date: string | null;
  status: 'open' | 'won' | 'lost';
  assigned_admin_id: string | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
}

interface Assignee {
  id: string;
  name: string;
}

/** The CRM's Deal (with its contact, stage and assignee when known). */
export function dealDto(r: DealRow, extras: { contact?: ContactDto; stage?: StageRow; assignee?: Assignee } = {}) {
  return {
    id: r.id,
    user_id: r.created_by ?? '',
    account_id: WACRM_ACCOUNT_ID,
    pipeline_id: r.pipeline_id,
    stage_id: r.stage_id,
    contact_id: r.business_id,
    conversation_id: r.conversation_id ?? undefined,
    assigned_to: r.assigned_admin_id ?? undefined,
    title: r.title,
    value: fromMinor(r.value_minor, r.currency),
    value_minor: Number(r.value_minor),
    currency: r.currency,
    notes: r.notes ?? undefined,
    expected_close_date: r.expected_close_date ?? undefined,
    status: r.status,
    closed_at: iso(r.closed_at),
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    ...(extras.contact ? { contact: extras.contact } : {}),
    ...(extras.stage ? { stage: stageDto(extras.stage) } : {}),
    ...(extras.assignee
      ? {
          assignee: {
            id: extras.assignee.id,
            user_id: extras.assignee.id,
            account_id: WACRM_ACCOUNT_ID,
            full_name: extras.assignee.name,
            email: null,
            avatar_url: null,
            account_role: 'owner',
          },
        }
      : {}),
  };
}

// `date` is read as text so a calendar date never shifts through a timezone.
const DEAL_SELECT = `select d.id, d.pipeline_id, d.stage_id, d.business_id, d.conversation_id, d.title, d.value_minor::text as value_minor,
       d.currency, d.notes, d.expected_close_date::text as expected_close_date, d.status, d.assigned_admin_id, d.closed_at,
       d.created_at, d.updated_at, null::uuid as created_by
  from wacrm_deal d`;

/** Deals with their contact, stage and assignee, as the board and the contact panel read them. */
async function hydrate(rows: DealRow[]) {
  const contacts = await contactsByIds([...new Set(rows.map((r) => r.business_id).filter((id): id is string => !!id))]);
  const stageIds = [...new Set(rows.map((r) => r.stage_id))];
  const stages = new Map(
    (stageIds.length ? await many<StageRow>('select * from wacrm_stage where id = any($1::uuid[])', [stageIds]) : []).map((s) => [s.id, s]),
  );
  const adminIds = [...new Set(rows.map((r) => r.assigned_admin_id).filter((id): id is string => !!id))];
  const admins = new Map(
    (adminIds.length ? await many<Assignee>('select id, name from admins where id = any($1::uuid[])', [adminIds]) : []).map((a) => [a.id, a]),
  );
  return rows.map((r) =>
    dealDto(r, {
      contact: r.business_id ? contacts.get(r.business_id) : undefined,
      stage: stages.get(r.stage_id),
      assignee: r.assigned_admin_id ? admins.get(r.assigned_admin_id) : undefined,
    }),
  );
}

export async function listDeals(q: { pipelineId?: string; contactId?: string }) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.pipelineId) {
    params.push(q.pipelineId);
    where.push(`d.pipeline_id = $${params.length}`);
  }
  if (q.contactId) {
    params.push(q.contactId);
    where.push(`d.business_id = $${params.length}`);
  }
  const rows = await many<DealRow>(
    `${DEAL_SELECT}${where.length ? ` where ${where.join(' and ')}` : ''} order by d.created_at desc, d.id limit 2000`,
    params,
  );
  return { deals: await hydrate(rows) };
}

async function getDeal(id: string) {
  const row = await one<DealRow>(`${DEAL_SELECT} where d.id = $1`, [id]);
  if (!row) throw Errors.notFound('Deal not found');
  return (await hydrate([row]))[0];
}

export interface DealInput {
  title?: string;
  value?: number;
  currency?: string;
  contact_id?: string | null;
  conversation_id?: string | null;
  pipeline_id?: string;
  stage_id?: string;
  assigned_to?: string | null;
  notes?: string | null;
  expected_close_date?: string | null;
  status?: 'open' | 'won' | 'lost';
}

/** The stage must belong to the pipeline, the store must be a contact, the assignee an owner admin. */
async function checkRefs(pipelineId: string, input: DealInput) {
  if (input.stage_id) {
    const ok = await one('select 1 from wacrm_stage where id = $1 and pipeline_id = $2', [input.stage_id, pipelineId]);
    if (!ok) throw Errors.validation('That stage is not in this pipeline');
  }
  if (input.contact_id) await assertContact(input.contact_id);
  if (input.assigned_to) {
    const ok = await one(`select 1 from admins where id = $1 and role = 'owner' and is_active`, [input.assigned_to]);
    if (!ok) throw Errors.validation('Only an active platform owner can be assigned a deal');
  }
}

export async function createDeal(input: DealInput & { title: string; pipeline_id: string; stage_id: string; currency: string }) {
  await checkRefs(input.pipeline_id, input);
  // The deal points at the store's conversation when there is one (the CRM's form looked it up).
  const conversationId =
    input.conversation_id ??
    (input.contact_id
      ? ((await one<{ id: string }>('select id from wacrm_conversation where business_id = $1', [input.contact_id]))?.id ?? null)
      : null);
  const status = input.status ?? 'open';
  const row = await one<{ id: string }>(
    `insert into wacrm_deal
       (pipeline_id, stage_id, business_id, conversation_id, title, value_minor, currency, notes, expected_close_date,
        status, assigned_admin_id, closed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, case when $10 = 'open' then null else now() end)
     returning id`,
    [
      input.pipeline_id,
      input.stage_id,
      input.contact_id ?? null,
      conversationId,
      input.title,
      toMinor(input.value ?? 0, input.currency),
      input.currency,
      input.notes ?? null,
      input.expected_close_date ?? null,
      status,
      input.assigned_to ?? null,
    ],
  );
  return { deal: await getDeal(row!.id) };
}

/**
 * Any of the deal's fields, including a move to another stage and won / lost / reopen. Closing
 * stamps closed_at (the dashboard's "won this period"); reopening clears it.
 */
export async function updateDeal(id: string, input: DealInput) {
  const before = await one<{ pipeline_id: string; currency: string }>('select pipeline_id, currency from wacrm_deal where id = $1', [id]);
  if (!before) throw Errors.notFound('Deal not found');
  const pipelineId = input.pipeline_id ?? before.pipeline_id;
  if (input.pipeline_id && input.pipeline_id !== before.pipeline_id && !input.stage_id) {
    throw Errors.validation('Moving a deal to another pipeline needs a stage in it');
  }
  await checkRefs(pipelineId, input);

  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (input.title !== undefined) set('title', input.title);
  if (input.currency !== undefined) set('currency', input.currency);
  if (input.value !== undefined) set('value_minor', toMinor(input.value, input.currency ?? before.currency));
  if (input.contact_id !== undefined) set('business_id', input.contact_id);
  if (input.conversation_id !== undefined) set('conversation_id', input.conversation_id);
  if (input.pipeline_id !== undefined) set('pipeline_id', input.pipeline_id);
  if (input.stage_id !== undefined) set('stage_id', input.stage_id);
  if (input.assigned_to !== undefined) set('assigned_admin_id', input.assigned_to);
  if (input.notes !== undefined) set('notes', input.notes);
  if (input.expected_close_date !== undefined) set('expected_close_date', input.expected_close_date);
  if (input.status !== undefined) {
    set('status', input.status);
    sets.push(
      `closed_at = case when $${params.length} = 'open' then null when status = 'open' then now() else coalesce(closed_at, now()) end`,
    );
  }
  if (sets.length) await exec(`update wacrm_deal set ${sets.join(', ')}, updated_at = now() where id = $1`, params);
  return { deal: await getDeal(id) };
}

export async function deleteDeal(id: string) {
  const deleted = await exec('delete from wacrm_deal where id = $1', [id]);
  if (!deleted) throw Errors.notFound('Deal not found');
  return { success: true };
}
