import type { PoolClient } from 'pg';
import { one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { TERMINAL_STATUSES } from './campaign-lead-status';
import { requestCampaignRecalc } from './queue/requests';

/**
 * Personalized steps (docs/mailcrm.md §Personalized steps): a step whose copy is written per lead.
 * In `wait_for_all` mode a lead waits (`needs_custom_email`, no slots) until every personalized
 * step it has not been sent yet is written; in `asap` mode it is never held and each step goes out
 * once written. Quickly's campaigns.py rules, with two fixes: a lead released from waiting goes
 * back to `contacted` if it was already emailed (Quickly always said `active`), and only the
 * affected campaign is re-planned.
 */

export interface ReconcileResult {
  ok: true;
  transitionedToNeedsCustomEmail: number;
  transitionedToActive: number;
  totalChecked: number;
}

/** `contacted` when the lead already got an email from this campaign, else `active`. */
const RELEASED_STATUS = `case when exists (
    select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id
  ) then 'contacted' else 'active' end`;

/** Personalized steps of a campaign this enrollment has neither been sent nor had written. */
const PENDING_COUNT = `(
  select count(*) from mailcrm_step s
   where s.campaign_id = cl.campaign_id and s.sequence_type = 'personalized'
     and not exists (select 1 from mailcrm_email_log e
                      where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.step_position = s.position)
     and not exists (select 1 from mailcrm_custom_email ce where ce.campaign_lead_id = cl.id and ce.step_id = s.id)
)`;

/**
 * Put every enrollment of a campaign (or just `campaignLeadIds`) in the status its personalized
 * steps call for. Finished enrollments are left alone. Idempotent. The caller asks for the rebuild.
 */
export async function reconcilePersonalized(
  client: PoolClient,
  campaignId: string,
  campaignLeadIds?: string[],
): Promise<ReconcileResult> {
  const c = (
    await client.query<{ mode: string; personalized: string; total: string }>(
      `select c.custom_sequence_mode as mode,
              (select count(*) from mailcrm_step s where s.campaign_id = c.id and s.sequence_type = 'personalized') as personalized,
              (select count(*) from mailcrm_campaign_lead cl where cl.campaign_id = c.id
                 and ($2::uuid[] is null or cl.id = any($2::uuid[]))) as total
         from mailcrm_campaign c where c.id = $1`,
      [campaignId, campaignLeadIds ?? null],
    )
  ).rows[0];
  if (!c) throw Errors.notFound('Campaign not found');
  const scope = `cl.campaign_id = $1 and ($2::uuid[] is null or cl.id = any($2::uuid[]))`;
  const params = [campaignId, campaignLeadIds ?? null];

  // Nothing to write (no personalized steps), or ASAP mode: nobody waits.
  if (Number(c.personalized) === 0 || c.mode === 'asap') {
    const released = await client.query(
      `update mailcrm_campaign_lead cl set enrollment_status = ${RELEASED_STATUS}, updated_at = now()
        where ${scope} and cl.enrollment_status = 'needs_custom_email'`,
      params,
    );
    return { ok: true, transitionedToNeedsCustomEmail: 0, transitionedToActive: released.rowCount ?? 0, totalChecked: Number(c.total) };
  }

  const held = await client.query(
    `update mailcrm_campaign_lead cl set enrollment_status = 'needs_custom_email', updated_at = now()
      where ${scope} and cl.enrollment_status in ('active', 'contacted') and ${PENDING_COUNT} > 0`,
    params,
  );
  const released = await client.query(
    `update mailcrm_campaign_lead cl set enrollment_status = ${RELEASED_STATUS}, updated_at = now()
      where ${scope} and cl.enrollment_status = 'needs_custom_email' and ${PENDING_COUNT} = 0`,
    params,
  );
  return {
    ok: true,
    transitionedToNeedsCustomEmail: held.rowCount ?? 0,
    transitionedToActive: released.rowCount ?? 0,
    totalChecked: Number(c.total),
  };
}

/** The reconcile endpoint: run it and re-plan the campaign if anyone moved. */
export async function reconcileCampaign(campaignId: string): Promise<ReconcileResult> {
  const result = await transaction((client) => reconcilePersonalized(client, campaignId));
  if (result.transitionedToActive || result.transitionedToNeedsCustomEmail) {
    await requestCampaignRecalc(campaignId, 'personalized_reconcile');
  }
  return result;
}

async function personalizedStep(client: PoolClient, campaignId: string, stepId: string) {
  const step = (
    await client.query<{ id: string; position: number; sequence_type: string; is_html: boolean | null; fallback_subject: string | null; fallback_body: string | null }>(
      'select id, position, sequence_type, is_html, fallback_subject, fallback_body from mailcrm_step where id = $1 and campaign_id = $2',
      [stepId, campaignId],
    )
  ).rows[0];
  if (!step) throw Errors.notFound('Step not found in this campaign');
  if (step.sequence_type !== 'personalized') throw Errors.validation('This step is not a personalized step');
  return step;
}

export interface CustomEmailInput {
  subject?: string | null;
  body?: string | null;
  isHtml?: boolean | null;
}

/**
 * Write (or rewrite) one lead's copy for a personalized step. A blank subject or body falls back
 * to the step's fallback copy at send time. A waiting lead is released once nothing is left to
 * write (wait_for_all) or on its first write (asap).
 */
export async function writeCustomEmail(campaignId: string, leadId: string, stepId: string, input: CustomEmailInput) {
  let transitioned = false;
  let replan = false;
  await transaction(async (client) => {
    const mode = (await client.query<{ mode: string }>('select custom_sequence_mode as mode from mailcrm_campaign where id = $1', [campaignId]))
      .rows[0]?.mode;
    if (!mode) throw Errors.notFound('Campaign not found');
    await personalizedStep(client, campaignId, stepId);
    const cl = (
      await client.query<{ id: string; enrollment_status: string }>(
        'select id, enrollment_status from mailcrm_campaign_lead where campaign_id = $1 and lead_id = $2 for update',
        [campaignId, leadId],
      )
    ).rows[0];
    if (!cl) throw Errors.notFound('Lead not enrolled in this campaign');
    if (TERMINAL_STATUSES.includes(cl.enrollment_status)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `This lead's status is '${cl.enrollment_status}', so it needs no custom email`,
      );
    }
    await client.query(
      `insert into mailcrm_custom_email (campaign_lead_id, step_id, subject, body, is_html)
       values ($1, $2, $3, $4, $5)
       on conflict (campaign_lead_id, step_id)
       do update set subject = excluded.subject, body = excluded.body, is_html = excluded.is_html, updated_at = now()`,
      [cl.id, stepId, input.subject ?? null, input.body ?? null, input.isHtml ?? null],
    );
    const r = await reconcilePersonalized(client, campaignId, [cl.id]);
    transitioned = r.transitionedToActive > 0;
    // ASAP: the newly written step can be planned now even for a lead that was already sending.
    replan = transitioned || mode === 'asap';
  });
  if (replan) await requestCampaignRecalc(campaignId, 'custom_email_written');
  return { ok: true as const, stepId, leadId, subject: input.subject ?? null, leadTransitionedToActive: transitioned };
}

/**
 * "Use fallback for remaining": every lead still waiting for this step gets the step's fallback
 * copy (an empty override). Quickly did this with one request per lead from the browser. The
 * first email needs a fallback subject; every step needs a fallback body.
 */
export async function useFallbackForRemaining(campaignId: string, stepId: string): Promise<{ ok: true; applied: number }> {
  let applied = 0;
  let moved = false;
  await transaction(async (client) => {
    const step = await personalizedStep(client, campaignId, stepId);
    if (step.position === 0 && !(step.fallback_subject ?? '').trim()) {
      throw Errors.validation('The first email needs a fallback subject before it can be used for everyone');
    }
    if (!(step.fallback_body ?? '').trim()) {
      throw Errors.validation('Write a fallback body before using it for the remaining leads');
    }
    const res = await client.query(
      `insert into mailcrm_custom_email (campaign_lead_id, step_id, subject, body, is_html)
       select cl.id, $2, null, null, $3
         from mailcrm_campaign_lead cl
        where cl.campaign_id = $1
          and cl.enrollment_status not in ('bounced', 'unsubscribed', 'wrong_person', 'completed')
          and not exists (select 1 from mailcrm_custom_email ce where ce.campaign_lead_id = cl.id and ce.step_id = $2)
          and not exists (select 1 from mailcrm_email_log e
                           where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id and e.step_position = $4)
       on conflict do nothing`,
      [campaignId, stepId, step.is_html ?? false, step.position],
    );
    applied = res.rowCount ?? 0;
    const r = await reconcilePersonalized(client, campaignId);
    moved = r.transitionedToActive > 0 || applied > 0;
  });
  if (moved) await requestCampaignRecalc(campaignId, 'custom_email_fallback');
  return { ok: true, applied };
}

/** Whether a campaign has any personalized step (CSV import and manual adds hold leads then). */
export async function hasPersonalizedSteps(campaignId: string, client?: PoolClient): Promise<boolean> {
  const sql = `select exists (select 1 from mailcrm_step where campaign_id = $1 and sequence_type = 'personalized') as yes`;
  const row = client ? (await client.query<{ yes: boolean }>(sql, [campaignId])).rows[0] : await one<{ yes: boolean }>(sql, [campaignId]);
  return !!row?.yes;
}
