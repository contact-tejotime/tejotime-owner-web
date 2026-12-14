/**
 * Enrollment status, interest and send eligibility (docs/mailcrm.md §Eligibility), the same rules
 * as Quickly's campaign_lead_status.py. The planner, the sender and every "how many leads can be
 * sent to" count share these, so the queue never plans a send the sender would refuse.
 */

export const ENROLLMENT_STATUSES = [
  'active',
  'contacted',
  'completed',
  'bounced',
  'unsubscribed',
  'wrong_person',
  'needs_custom_email',
] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];

export const LEAD_INTERESTS = ['interested', 'not_interested', 'out_of_office', 'auto_reply'] as const;
export type LeadInterest = (typeof LEAD_INTERESTS)[number];

export const VERIFICATION_STATUSES = ['pending', 'valid', 'invalid', 'catch_all', 'unknown', 'risky'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/** A lead whose address check came back like this is never sent to. */
export const VERIFICATION_BLOCKS_SEND: readonly string[] = ['invalid', 'risky', 'pending'];

/** Finished with this campaign: nothing more is sent, and nothing (but a recovery) reopens it. */
export const TERMINAL_STATUSES: readonly string[] = ['bounced', 'unsubscribed', 'wrong_person', 'completed'];

export const enrollmentBlocksSends = (status: string | null | undefined): boolean =>
  !!status && TERMINAL_STATUSES.includes(status);

export const interestBlocksSends = (interest: string | null | undefined): boolean =>
  interest === 'not_interested' || interest === 'out_of_office';

export function mayReceiveSends(cl: {
  enrollmentStatus: string | null;
  interestStatus: string | null;
  sendingPaused: boolean;
  verificationStatus: string | null;
}): boolean {
  if (cl.verificationStatus && VERIFICATION_BLOCKS_SEND.includes(cl.verificationStatus)) return false;
  if (cl.sendingPaused) return false;
  if (enrollmentBlocksSends(cl.enrollmentStatus || 'active')) return false;
  return !interestBlocksSends(cl.interestStatus);
}

/**
 * SQL form of mayReceiveSends plus the sender's stop-on-reply rule, for a query that joins the
 * enrollment as `cl`, its lead as `l` and its campaign as `c`. `needs_custom_email` is not in the
 * list: such a lead waits for its personalized copy and gets no slots until then.
 */
export const ELIGIBLE_SQL = `(
  cl.sending_paused = false
  and cl.enrollment_status in ('active', 'contacted')
  and (cl.interest_status is null or cl.interest_status not in ('not_interested', 'out_of_office'))
  and (l.verification_status is null or l.verification_status not in ('invalid', 'risky', 'pending'))
  and (c.stop_on_reply = false or not exists (
    select 1 from mailcrm_lead_reply r where r.lead_id = cl.lead_id and r.campaign_id = cl.campaign_id
  ))
)`;

/**
 * The enrollment `cl`'s batch has been released, by its time or by "Send now" (0060, owner
 * 2026-12-14; docs/mailcrm.md §5A.7). A lead in a batch not yet released gets no queue slot, so the
 * planner's lead query reads this beside ELIGIBLE_SQL, and so does every "who is due but not
 * planned" count, which would otherwise report the waiting batches as missing sends. No batch (rows
 * from before 0060) is released.
 */
export const RELEASED_SQL = `(
  cl.batch_id is null or exists (
    select 1 from mailcrm_campaign_batch rb where rb.id = cl.batch_id and rb.released_at is not null
  )
)`;

export function normalizeEnrollmentStatus(raw: string | null | undefined, fallback: EnrollmentStatus = 'active'): EnrollmentStatus {
  const s = (raw ?? '').trim().toLowerCase();
  return (ENROLLMENT_STATUSES as readonly string[]).includes(s) ? (s as EnrollmentStatus) : fallback;
}

/** '' / 'none' / 'null' / anything unknown mean "no interest set". */
export function normalizeInterest(raw: string | null | undefined): LeadInterest | null {
  const s = (raw ?? '').trim().toLowerCase();
  return (LEAD_INTERESTS as readonly string[]).includes(s) ? (s as LeadInterest) : null;
}

/**
 * A verification value from a CSV cell or an add request. Quickly accepted only valid, invalid and
 * pending here; '' / null / none clear it, and anything else leaves the lead as it is (undefined).
 */
export function parseVerificationCell(raw: string | null | undefined): VerificationStatus | null | undefined {
  if (raw === undefined) return undefined;
  const s = (raw ?? '').trim().toLowerCase();
  if (s === '' || s === 'null' || s === 'none') return null;
  if (s === 'valid' || s === 'invalid' || s === 'pending') return s;
  return undefined;
}
