import { exec, many, one } from '../../db/pool';
import { contactsByIds } from './contacts.service';
import {
  conversationDto,
  messageDto,
  notificationDto,
  reactionDto,
  type ConversationRow,
  type MessageRow,
  type ReactionRow,
} from './inbox.service';

/**
 * The admin panel's live updates (docs/wacrm.md §Live updates). The CRM subscribed to Supabase
 * Realtime; WACRM polls this instead (every 2 s while the tab is visible). Every WACRM write sets
 * `updated_at = now()`, and this returns what changed since the last poll's cursor.
 *
 * The cursor is the DATABASE's clock when the previous poll ran, and each poll re-reads the last
 * OVERLAP of it: `updated_at` is a transaction's start time, so a transaction that began before
 * the cursor but committed after it would otherwise never be seen. The client de-duplicates on
 * (id, updated_at), so the overlap costs nothing but bytes.
 */

const OVERLAP = "interval '10 seconds'";
const MESSAGE_CAP = 500;
const CONVERSATION_CAP = 200;

interface PresenceRow {
  admin_id: string;
  status: 'online' | 'away';
  last_seen_at: Date;
  updated_at: Date;
}

const presenceDto = (r: PresenceRow) => ({
  user_id: r.admin_id,
  status: r.status,
  last_seen_at: r.last_seen_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});

/** What the poller needs every time: the counts behind the sidebar badges. */
async function totals(adminId: string) {
  const row = await one<{ conversations: number; notifications: number }>(
    `select (select count(*)::int from wacrm_conversation where unread_count > 0) as conversations,
            (select count(*)::int from wacrm_notification where admin_id = $1 and read_at is null) as notifications`,
    [adminId],
  );
  return { unreadConversations: row?.conversations ?? 0, unreadNotifications: row?.notifications ?? 0 };
}

/**
 * Without `since`: only a cursor and the totals (the screens load their lists themselves). With it:
 * every conversation, message, notification and presence row changed since, and the open
 * conversation's reactions.
 */
export async function events(adminId: string, since: string | undefined, conversationId: string | undefined) {
  const clock = await one<{ now: Date }>('select now() as now');
  const cursor = clock!.now.toISOString();
  if (!since) {
    return { cursor, conversations: [], messages: [], reactions: [], notifications: [], presence: [], totals: await totals(adminId), truncated: false };
  }

  const from = `$1::timestamptz - ${OVERLAP}`;
  const [conversationRows, messageRows, notificationRows, presenceRows, reactionRows] = await Promise.all([
    many<ConversationRow>(
      `select * from wacrm_conversation where updated_at > ${from} order by updated_at limit ${CONVERSATION_CAP + 1}`,
      [since],
    ),
    many<MessageRow>(`select * from wacrm_message where updated_at > ${from} order by updated_at limit ${MESSAGE_CAP + 1}`, [since]),
    many<Parameters<typeof notificationDto>[0]>(
      `select n.*, a.name as actor_name
         from wacrm_notification n left join admins a on a.id = n.actor_admin_id
        where n.admin_id = $2 and n.updated_at > ${from}
        order by n.updated_at limit 100`,
      [since, adminId],
    ),
    many<PresenceRow>(`select * from wacrm_presence where updated_at > ${from}`, [since]),
    conversationId
      ? many<ReactionRow>(`select * from wacrm_reaction where conversation_id = $2 and updated_at > ${from} order by updated_at`, [
          since,
          conversationId,
        ])
      : Promise.resolve([] as ReactionRow[]),
  ]);

  const convs = conversationRows.slice(0, CONVERSATION_CAP);
  const contacts = await contactsByIds([
    ...new Set([...convs.map((c) => c.business_id), ...notificationRows.map((n) => n.business_id).filter((id): id is string => !!id)]),
  ]);

  return {
    cursor,
    conversations: convs.filter((c) => contacts.has(c.business_id)).map((c) => conversationDto(c, contacts.get(c.business_id))),
    messages: messageRows.slice(0, MESSAGE_CAP).map(messageDto),
    reactions: reactionRows.map(reactionDto),
    notifications: notificationRows.map((n) => notificationDto(n, n.business_id ? contacts.get(n.business_id) : undefined)),
    presence: presenceRows.map(presenceDto),
    totals: await totals(adminId),
    // Too much changed to deliver: the client reloads its lists instead of applying a partial set.
    truncated: messageRows.length > MESSAGE_CAP || conversationRows.length > CONVERSATION_CAP,
  };
}

/** Every owner admin's presence, for the first render (later changes come through events). */
export async function listPresence() {
  const rows = await many<PresenceRow>(
    `select p.* from wacrm_presence p join admins a on a.id = p.admin_id where a.is_active and a.role = 'owner'`,
  );
  return { presence: rows.map(presenceDto) };
}

/** The heartbeat (every 60 s from an open tab, and on visibility changes). */
export async function heartbeat(adminId: string, status: 'online' | 'away') {
  await exec(
    `insert into wacrm_presence (admin_id, status, last_seen_at, updated_at) values ($1, $2, now(), now())
     on conflict (admin_id) do update set status = excluded.status, last_seen_at = now(), updated_at = now()`,
    [adminId, status],
  );
  return { success: true };
}
