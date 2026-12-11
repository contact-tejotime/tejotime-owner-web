import type { IDataObject } from 'n8n-workflow';
import { bool, choice, coll, idOf, loaded, loadedMulti, locator, num, param, str, text, type Resource } from '../spec';

const threadId = locator('threadId', 'Thread', 'searchThreads');
const notificationId = locator('notificationId', 'Notification', 'searchNotifications');
/** An optional mailbox: empty means every mailbox. */
const someMailbox = (name: string) => loaded(name, 'Mailbox', 'getMailboxesOrAll', { description: 'Empty: every mailbox' });

/**
 * The Inbox (Quickly's Unibox). Its value stays `unibox`, so workflows saved before the owner renamed
 * it on 2026-12-11 keep working. Fix: threads are picked by their own id, so there is no Quickly "inbox||thread"
 * composite to get wrong, and sending finds In-Reply-To by itself when a thread is given.
 */
export const unibox: Resource = {
  value: 'unibox',
  name: 'Inbox',
  operations: [
    {
      value: 'listConversations',
      name: 'Get Many Conversations',
      action: 'Get many conversations',
      description: 'Threads, newest first',
      method: 'GET',
      path: '/unibox',
      output: 'pages',
      pageSize: 200,
      fields: [
        coll('uniboxFilters', 'Filters', [
          bool('leadsOnly', 'Leads Only', true, { description: 'Whether to show only threads with a lead' }),
          choice(
            'leadStatus',
            'Lead Status',
            [
              ['active', 'Active'],
              ['contacted', 'Contacted'],
              ['completed', 'Completed'],
              ['bounced', 'Bounced'],
              ['unsubscribed', 'Unsubscribed'],
              ['wrong_person', 'Wrong Person'],
              ['needs_custom_email', 'Needs Custom Email'],
              ['replied', 'Replied'],
              ['interested', 'Interested'],
              ['not_interested', 'Not Interested'],
              ['out_of_office', 'Out of Office'],
              ['auto_reply', 'Auto Reply'],
            ],
            'replied',
          ),
        ]),
      ],
      request: (ctx, i) => ({ qs: { leadsOnly: true, ...param<IDataObject>(ctx, i, 'uniboxFilters', {}) } }),
    },
    {
      value: 'getSyncStatus',
      name: 'Get Sync Status',
      action: 'Get the sync status',
      description: 'Each mailbox’s sync state and the first sync’s progress',
      method: 'GET',
      path: '/unibox/status',
      fields: [someMailbox('statusMailboxId')],
      request: (ctx, i) => ({ qs: { mailboxId: param<string>(ctx, i, 'statusMailboxId', '') } }),
    },
    {
      value: 'getUnreadCount',
      name: 'Get Unread Count',
      action: 'Get the unread lead replies',
      description: 'How many lead threads have an unread reply',
      method: 'GET',
      path: '/unibox/notifications',
    },
    { value: 'getThread', name: 'Get Thread', action: 'Get a thread', description: 'A thread with its messages', method: 'GET', path: '/unibox/threads/{threadId}', fields: [threadId] },
    {
      value: 'markThreadRead',
      name: 'Mark Thread Read',
      action: 'Mark a thread read',
      description: 'Clear the thread’s unread reply',
      method: 'POST',
      path: '/unibox/threads/{threadId}/mark-read',
      fields: [threadId],
    },
    {
      value: 'sync',
      name: 'Sync',
      action: 'Sync the mailboxes',
      description: 'Fetch new mail now',
      method: 'POST',
      path: '/unibox/sync',
      fields: [someMailbox('syncMailboxId')],
      request: (ctx, i) => ({ body: param<string>(ctx, i, 'syncMailboxId', '') ? { mailboxId: param<string>(ctx, i, 'syncMailboxId') } : {} }),
    },
    {
      value: 'loadMore',
      name: 'Load Older Mail',
      action: 'Load older mail',
      description: 'Fetch mail from before what the Inbox holds',
      method: 'POST',
      path: '/unibox/load-more',
      fields: [someMailbox('loadMailboxId'), num('windowDays', 'Days', 7, { typeOptions: { minValue: 1, maxValue: 60 } })],
      request: (ctx, i) => ({
        body: {
          windowDays: param<number>(ctx, i, 'windowDays', 7),
          ...(param<string>(ctx, i, 'loadMailboxId', '') ? { mailboxId: param<string>(ctx, i, 'loadMailboxId') } : {}),
        },
      }),
    },
    {
      value: 'sendEmail',
      name: 'Send Email',
      action: 'Send an email from the Inbox',
      description: 'Send, or reply in a thread',
      method: 'POST',
      path: '/unibox/send',
      fields: [
        locator('sendMailboxId', 'From Mailbox', 'searchMailboxes'),
        str('toEmail', 'To Email', { required: true, placeholder: 'name@example.com' }),
        str('subject', 'Subject'),
        text('body', 'Body', { required: true }),
        coll('sendFields', 'Additional Fields', [
          str('threadId', 'Reply in Thread ID', { description: 'An Inbox thread id: the reply joins it, with In-Reply-To found for you' }),
          str('inReplyTo', 'In-Reply-To'),
          str('references', 'References'),
          bool('isHtml', 'Is HTML', false),
        ]),
      ],
      request: (ctx, i) => ({
        body: {
          mailboxId: idOf(ctx, i, 'sendMailboxId'),
          toEmail: param<string>(ctx, i, 'toEmail').trim(),
          subject: param<string>(ctx, i, 'subject', ''),
          body: param<string>(ctx, i, 'body'),
          ...Object.fromEntries(Object.entries(param<IDataObject>(ctx, i, 'sendFields', {})).filter(([, v]) => v !== '')),
        },
      }),
    },
  ],
};

export const notification: Resource = {
  value: 'notification',
  name: 'Notification',
  operations: [
    {
      value: 'list',
      name: 'Get Many',
      action: 'Get many notifications',
      description: 'Your notifications, newest first',
      method: 'GET',
      path: '/notifications',
      output: 'offset',
      pageSize: 200,
      fields: [
        coll('notificationFilters', 'Filters', [
          bool('unreadOnly', 'Unread Only', false),
          choice('category', 'Category', [['email', 'Email'], ['lead', 'Leads'], ['system', 'System']], 'lead'),
          str('q', 'Search'),
        ]),
      ],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'notificationFilters', {}) }),
    },
    {
      value: 'markRead',
      name: 'Mark Read',
      action: 'Mark a notification read',
      description: 'Mark one notification read',
      method: 'PATCH',
      path: '/notifications/{notificationId}/read',
      fields: [notificationId],
    },
    { value: 'markAllRead', name: 'Mark All Read', action: 'Mark all notifications read', description: 'Mark every notification read', method: 'POST', path: '/notifications/read-all' },
    { value: 'delete', name: 'Delete', action: 'Delete a notification', description: 'Delete one notification', method: 'DELETE', path: '/notifications/{notificationId}', fields: [notificationId] },
    { value: 'unreadCount', name: 'Get Unread Count', action: 'Get the unread count', description: 'How many notifications are unread', method: 'GET', path: '/notifications/unread-count' },
    { value: 'getConfig', name: 'Get Settings', action: 'Get the notification settings', description: 'Email notifications and their events', method: 'GET', path: '/notifications/config' },
    {
      value: 'updateConfig',
      name: 'Update Settings',
      action: 'Update the notification settings',
      description: 'Email notifications: on or off, where, which events, how many an hour',
      method: 'PUT',
      path: '/notifications/config',
      fields: [
        bool('notifyEnabled', 'Email Notifications', false),
        str('notificationEmail', 'Send To', { placeholder: 'name@example.com', description: 'Empty: your login address' }),
        loadedMulti('notificationEvents', 'Events', 'getEvents', { description: 'None chosen: every event' }),
        num('rateLimitPerHour', 'At Most per Hour', 10, { typeOptions: { minValue: 1, maxValue: 100 } }),
        loaded('senderMailboxId', 'Send From Mailbox', 'getMailboxesOrAll', { description: 'Empty: the first mailbox that can send' }),
      ],
      request: (ctx, i) => ({
        body: {
          enabled: param<boolean>(ctx, i, 'notifyEnabled', false),
          notificationEmail: param<string>(ctx, i, 'notificationEmail', '').trim(),
          events: param<string[]>(ctx, i, 'notificationEvents', []),
          rateLimitPerHour: param<number>(ctx, i, 'rateLimitPerHour', 10),
          senderMailboxId: param<string>(ctx, i, 'senderMailboxId', '') || null,
        },
      }),
    },
  ],
};
