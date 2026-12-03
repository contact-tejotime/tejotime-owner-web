/**
 * How a WACRM message's delivery status may move (docs/wacrm.md). Ported from the CRM's
 * lib/whatsapp/message-status.ts (MIT). Pure: no imports.
 *
 * Meta does not promise order (a "read" can land before its "delivered"), so a status only ever
 * moves FORWARD along sending → sent → delivered → read, and `failed` is reachable only from
 * sending/sent: a message the phone already showed as delivered cannot later fail.
 */
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';

export const MESSAGE_STATUSES: readonly MessageStatus[] = ['sending', 'sent', 'delivered', 'read', 'failed'];

const SUCCESS_LADDER: readonly MessageStatus[] = ['sending', 'sent', 'delivered', 'read'];
const FAILABLE_FROM: readonly MessageStatus[] = ['sending', 'sent'];

export function isMessageStatus(value: unknown): value is MessageStatus {
  return typeof value === 'string' && (MESSAGE_STATUSES as readonly string[]).includes(value);
}

export function canAdvanceMessageStatus(current: string, incoming: string): boolean {
  if (!isMessageStatus(incoming) || !isMessageStatus(current)) return false;
  if (incoming === 'failed') return FAILABLE_FROM.includes(current);
  if (current === 'failed') return false;
  return SUCCESS_LADDER.indexOf(incoming) > SUCCESS_LADDER.indexOf(current);
}

/** The current statuses a row may be in for `incoming` to apply: the SQL `status = any($n)` list. */
export function statusesAdvanceableTo(incoming: string): MessageStatus[] {
  return MESSAGE_STATUSES.filter((current) => canAdvanceMessageStatus(current, incoming));
}

function applyOrder(status: string): number {
  const rung = SUCCESS_LADDER.indexOf(status as MessageStatus);
  return rung < 0 ? SUCCESS_LADDER.length : rung;
}

/**
 * Applying several buffered statuses at once (they arrived before the row existed): the furthest
 * one reachable from `current`, trying them in ladder order. Null when none moves it.
 */
export function furthestReachableStatus(current: string, candidates: readonly string[]): MessageStatus | null {
  let reached: string = current;
  let moved = false;
  for (const candidate of [...candidates].sort((a, b) => applyOrder(a) - applyOrder(b))) {
    if (canAdvanceMessageStatus(reached, candidate)) {
      reached = candidate;
      moved = true;
    }
  }
  return moved ? (reached as MessageStatus) : null;
}
