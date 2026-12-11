import type { PoolClient } from 'pg';
import { many, transaction } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { campaignRow } from './campaigns.service';
import { reconcilePersonalized } from './personalized';
import { holdQueueLock } from './queue/lock';
import { requestGlobalRecalc } from './queue/requests';

/**
 * A campaign's steps (Quickly's "sequences") and their A/B variants (docs/mailcrm.md §Sequences).
 * Positions start at 0 and stay gapless: a delete renumbers the steps after it. A personalized
 * step has no variants: its copy is written per lead.
 */

export interface VariantRow {
  id: string;
  step_id: string;
  label: string;
  subject: string | null;
  body: string;
  is_html: boolean | null;
  preview_text: string | null;
  enabled: boolean;
  created_at: Date;
}

export interface StepRow {
  id: string;
  campaign_id: string;
  position: number;
  subject: string | null;
  body: string;
  is_html: boolean | null;
  preview_text: string | null;
  wait_days: number;
  sequence_type: 'standard' | 'personalized';
  fallback_subject: string | null;
  fallback_body: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface VariantDto {
  id: string;
  stepId: string;
  label: string;
  subject: string | null;
  body: string;
  isHtml: boolean | null;
  previewText: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface StepDto {
  id: string;
  campaignId: string;
  position: number;
  subject: string | null;
  body: string;
  waitDays: number;
  isHtml: boolean | null;
  previewText: string | null;
  sequenceType: 'standard' | 'personalized';
  fallbackSubject: string | null;
  fallbackBody: string | null;
  createdAt: string;
  updatedAt: string;
  variants: VariantDto[];
}

export const variantDto = (v: VariantRow): VariantDto => ({
  id: v.id,
  stepId: v.step_id,
  label: v.label,
  subject: v.subject,
  body: v.body,
  isHtml: v.is_html,
  previewText: v.preview_text,
  enabled: v.enabled,
  createdAt: v.created_at.toISOString(),
});

const stepDto = (s: StepRow, variants: VariantRow[]): StepDto => ({
  id: s.id,
  campaignId: s.campaign_id,
  position: s.position,
  subject: s.subject,
  body: s.body,
  waitDays: s.wait_days,
  isHtml: s.is_html,
  previewText: s.preview_text,
  sequenceType: s.sequence_type,
  fallbackSubject: s.fallback_subject,
  fallbackBody: s.fallback_body,
  createdAt: s.created_at.toISOString(),
  updatedAt: s.updated_at.toISOString(),
  variants: s.sequence_type === 'personalized' ? [] : variants.map(variantDto),
});

export async function stepRows(campaignId: string): Promise<StepRow[]> {
  return many<StepRow>('select * from mailcrm_step where campaign_id = $1 order by position', [campaignId]);
}

export async function listSteps(campaignId: string): Promise<StepDto[]> {
  await campaignRow(campaignId);
  const steps = await stepRows(campaignId);
  const variants = steps.length
    ? await many<VariantRow>('select * from mailcrm_step_variant where step_id = any($1::uuid[]) order by created_at, id', [steps.map((s) => s.id)])
    : [];
  return steps.map((s) => stepDto(s, variants.filter((v) => v.step_id === s.id)));
}

async function stepRow(client: PoolClient, campaignId: string, stepId: string): Promise<StepRow> {
  const row = (await client.query<StepRow>('select * from mailcrm_step where id = $1 and campaign_id = $2 for update', [stepId, campaignId]))
    .rows[0];
  if (!row) throw Errors.notFound('Step not found');
  return row;
}

async function hasLeads(client: PoolClient, campaignId: string): Promise<boolean> {
  const { rows } = await client.query<{ yes: boolean }>(
    'select exists (select 1 from mailcrm_campaign_lead where campaign_id = $1) as yes',
    [campaignId],
  );
  return !!rows[0]?.yes;
}

async function getStep(campaignId: string, stepId: string): Promise<StepDto> {
  const steps = await listSteps(campaignId);
  const step = steps.find((s) => s.id === stepId);
  if (!step) throw Errors.notFound('Step not found');
  return step;
}

export interface StepInput {
  subject?: string | null;
  body?: string;
  waitDays?: number;
  isHtml?: boolean | null;
  previewText?: string | null;
  sequenceType?: 'standard' | 'personalized';
  fallbackSubject?: string | null;
  fallbackBody?: string | null;
}

/** Add a step at the end. Enrolled leads get slots for it once the queue is rebuilt. */
export async function createStep(campaignId: string, input: StepInput): Promise<StepDto> {
  let replan = false;
  const id = await transaction(async (client) => {
    await campaignRow(campaignId, client);
    // Serialise step adds on this campaign so two at once cannot take the same position.
    await client.query('select id from mailcrm_campaign where id = $1 for update', [campaignId]);
    const { rows } = await client.query<{ id: string }>(
      `insert into mailcrm_step
         (campaign_id, position, subject, body, is_html, preview_text, wait_days, sequence_type, fallback_subject, fallback_body)
       values ($1, (select coalesce(max(position) + 1, 0) from mailcrm_step where campaign_id = $1),
               $2, $3, $4, $5, $6, $7, $8, $9)
       returning id`,
      [
        campaignId,
        input.subject ?? null,
        input.body ?? '',
        input.isHtml ?? null,
        input.previewText ?? null,
        input.waitDays ?? 0,
        input.sequenceType ?? 'standard',
        input.fallbackSubject ?? null,
        input.fallbackBody ?? null,
      ],
    );
    if (input.sequenceType === 'personalized') await reconcilePersonalized(client, campaignId);
    replan = await hasLeads(client, campaignId);
    return rows[0].id;
  });
  if (replan) await requestGlobalRecalc('step_created');
  return getStep(campaignId, id);
}

/**
 * Edit a step. Fields left out are unchanged. A type change re-checks who needs custom copy; a
 * wait change moves follow-ups, so both ask for a rebuild when the campaign has leads.
 */
export async function updateStep(campaignId: string, stepId: string, patch: StepInput): Promise<StepDto> {
  let replan = false;
  await transaction(async (client) => {
    const current = await stepRow(client, campaignId, stepId);
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.subject !== undefined) set('subject', patch.subject);
    if (patch.body !== undefined) set('body', patch.body);
    if (patch.isHtml !== undefined) set('is_html', patch.isHtml);
    if (patch.previewText !== undefined) set('preview_text', patch.previewText);
    if (patch.fallbackSubject !== undefined) set('fallback_subject', patch.fallbackSubject);
    if (patch.fallbackBody !== undefined) set('fallback_body', patch.fallbackBody);
    if (patch.waitDays !== undefined) set('wait_days', patch.waitDays);
    if (patch.sequenceType !== undefined) set('sequence_type', patch.sequenceType);
    if (sets.length === 0) return;
    params.push(stepId);
    await client.query(`update mailcrm_step set ${sets.join(', ')}, updated_at = now() where id = $${params.length}`, params);

    const typeChanged = patch.sequenceType !== undefined && patch.sequenceType !== current.sequence_type;
    if (typeChanged) await reconcilePersonalized(client, campaignId);
    const waitChanged = patch.waitDays !== undefined && patch.waitDays !== current.wait_days;
    replan = (typeChanged || waitChanged) && (await hasLeads(client, campaignId));
  });
  if (replan) await requestGlobalRecalc('step_updated');
  return getStep(campaignId, stepId);
}

/** Delete a step and close the gap in positions. */
export async function deleteStep(campaignId: string, stepId: string): Promise<{ ok: true }> {
  let replan = false;
  await transaction(async (client) => {
    // Its variants go too, and planned emails that picked one are updated (variant set to null).
    await holdQueueLock(client);
    const step = await stepRow(client, campaignId, stepId);
    await client.query('delete from mailcrm_step where id = $1', [stepId]);
    // The position constraint is deferred, so shifting every later step down in one statement is safe.
    await client.query('update mailcrm_step set position = position - 1, updated_at = now() where campaign_id = $1 and position > $2', [
      campaignId,
      step.position,
    ]);
    if (step.sequence_type === 'personalized') await reconcilePersonalized(client, campaignId);
    replan = await hasLeads(client, campaignId);
  });
  if (replan) await requestGlobalRecalc('step_deleted');
  return { ok: true };
}

// ---- Variants ----

async function standardStep(client: PoolClient | null, campaignId: string, stepId: string): Promise<StepRow> {
  const rows = client
    ? (await client.query<StepRow>('select * from mailcrm_step where id = $1 and campaign_id = $2', [stepId, campaignId])).rows
    : await many<StepRow>('select * from mailcrm_step where id = $1 and campaign_id = $2', [stepId, campaignId]);
  const step = rows[0];
  if (!step) throw Errors.notFound('Step not found');
  if (step.sequence_type === 'personalized') throw Errors.validation('A/B variants are not supported for personalized steps');
  return step;
}

export async function listVariants(campaignId: string, stepId: string): Promise<VariantDto[]> {
  const rows = await many<StepRow>('select * from mailcrm_step where id = $1 and campaign_id = $2', [stepId, campaignId]);
  if (!rows[0]) throw Errors.notFound('Step not found');
  if (rows[0].sequence_type === 'personalized') return [];
  return (await many<VariantRow>('select * from mailcrm_step_variant where step_id = $1 order by created_at, id', [stepId])).map(variantDto);
}

export interface VariantInput {
  label?: string;
  subject?: string | null;
  body?: string;
  isHtml?: boolean | null;
  previewText?: string | null;
  enabled?: boolean;
}

export async function createVariant(campaignId: string, stepId: string, input: VariantInput & { body: string }): Promise<VariantDto> {
  return transaction(async (client) => {
    await standardStep(client, campaignId, stepId);
    const { rows } = await client.query<VariantRow>(
      `insert into mailcrm_step_variant (step_id, label, subject, body, is_html, preview_text, enabled)
       values ($1, $2, $3, $4, $5, $6, $7) returning *`,
      [stepId, input.label ?? '', input.subject ?? null, input.body, input.isHtml ?? null, input.previewText ?? null, input.enabled ?? true],
    );
    return variantDto(rows[0]);
  });
}

export async function updateVariant(campaignId: string, stepId: string, variantId: string, patch: VariantInput): Promise<VariantDto> {
  return transaction(async (client) => {
    await standardStep(client, campaignId, stepId);
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.label !== undefined) set('label', patch.label);
    if (patch.subject !== undefined) set('subject', patch.subject);
    if (patch.body !== undefined) set('body', patch.body);
    if (patch.isHtml !== undefined) set('is_html', patch.isHtml);
    if (patch.previewText !== undefined) set('preview_text', patch.previewText);
    if (patch.enabled !== undefined) set('enabled', patch.enabled);
    params.push(variantId, stepId);
    const { rows } = await client.query<VariantRow>(
      `update mailcrm_step_variant set ${[...sets, 'updated_at = now()'].join(', ')}
        where id = $${params.length - 1} and step_id = $${params.length} returning *`,
      params,
    );
    if (!rows[0]) throw Errors.notFound('Variant not found');
    return variantDto(rows[0]);
  });
}

export async function deleteVariant(campaignId: string, stepId: string, variantId: string): Promise<{ ok: true }> {
  return transaction(async (client) => {
    await holdQueueLock(client); // planned emails that picked this variant are updated (set to null)
    await standardStep(client, campaignId, stepId);
    const { rowCount } = await client.query('delete from mailcrm_step_variant where id = $1 and step_id = $2', [variantId, stepId]);
    if (!rowCount) throw Errors.notFound('Variant not found');
    return { ok: true as const };
  });
}
