import type { IDataObject } from 'n8n-workflow';
import { bool, choice, coll, locator, num, param, str, text, type Resource } from '../spec';

const mailboxId = locator('mailboxId', 'Mailbox', 'searchMailboxes');

/**
 * Quickly's Inbox resource. Mailboxes are created from MAILCRM_MAILBOXES in the backend's env file,
 * so there is no Create; everything else is here.
 */
export const mailbox: Resource = {
  value: 'mailbox',
  name: 'Mailbox',
  operations: [
    { value: 'getAll', name: 'Get Many', action: 'Get many mailboxes', description: 'Every mailbox, with today’s sends and status', method: 'GET', path: '/mailboxes', output: 'list' },
    { value: 'get', name: 'Get', action: 'Get a mailbox', description: 'One mailbox', method: 'GET', path: '/mailboxes/{mailboxId}', fields: [mailboxId] },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a mailbox',
      description: 'Sender name, signature, limits, warm-up or tracking hostname',
      method: 'PATCH',
      path: '/mailboxes/{mailboxId}',
      fields: [
        mailboxId,
        coll('mailboxUpdateFields', 'Update Fields', [
          str('displayName', 'Sender Name'),
          text('signature', 'Signature'),
          num('maxPerDay', 'Max Emails per Day', 50, { typeOptions: { minValue: 1, maxValue: 1000 } }),
          num('waitMinutes', 'Minutes Between Emails', 5, { typeOptions: { minValue: 1, maxValue: 120 } }),
          num('jitterSeconds', 'Random Extra Delay (Seconds)', 180, { typeOptions: { minValue: 0, maxValue: 600 } }),
          bool('rampUpEnabled', 'Warm-Up', false),
          num('rampUpStart', 'Warm-Up Start per Day', 5, { typeOptions: { minValue: 1, maxValue: 1000 } }),
          num('rampUpStep', 'Warm-Up Daily Increase', 2, { typeOptions: { minValue: 1, maxValue: 100 } }),
          num('rampUpPeriodDays', 'Warm-Up Period (Days)', 42, { typeOptions: { minValue: 1, maxValue: 3650 } }),
          str('trackingDomain', 'Tracking Hostname', {
            description: 'Your own hostname for tracking links (verify it in MailCRM first); empty uses the app address',
          }),
          bool('paused', 'Paused', false),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'mailboxUpdateFields', {}) };
        if (f.trackingDomain === '') f.trackingDomain = null;
        return { body: f };
      },
    },
    {
      value: 'delete',
      name: 'Delete',
      action: 'Delete a mailbox',
      description: 'Remove a mailbox that is no longer in the env file',
      method: 'DELETE',
      path: '/mailboxes/{mailboxId}',
      fields: [mailboxId, bool('reassign', 'Move Its Leads to Other Mailboxes', false)],
      request: (ctx, i) => ({ qs: { reassign: param<boolean>(ctx, i, 'reassign', false) } }),
    },
    {
      value: 'pause',
      name: 'Pause',
      action: 'Pause a mailbox',
      description: 'Stop sending from a mailbox',
      method: 'POST',
      path: '/mailboxes/{mailboxId}/pause',
      fields: [
        mailboxId,
        choice(
          'pauseAction',
          'Its Leads',
          [
            ['pause_leads', 'Pause Them', 'They wait for this mailbox'],
            ['reassign', 'Move Them', 'Other mailboxes of their campaigns take them over'],
          ],
          'pause_leads',
        ),
      ],
      request: (ctx, i) => ({ body: { action: param<string>(ctx, i, 'pauseAction') } }),
    },
    { value: 'unpause', name: 'Unpause', action: 'Resume a mailbox', description: 'Start sending again', method: 'POST', path: '/mailboxes/{mailboxId}/unpause', fields: [mailboxId] },
    {
      value: 'testConnection',
      name: 'Test Connection',
      action: 'Test a mailbox connection',
      description: 'Log in to Zoho Mail’s SMTP (and IMAP) with the env credentials',
      method: 'POST',
      path: '/mailboxes/{mailboxId}/test',
      fields: [mailboxId],
    },
    {
      value: 'sendTestEmail',
      name: 'Send Test Email',
      action: 'Send a test email from a mailbox',
      description: 'Send a short test email',
      method: 'POST',
      path: '/mailboxes/{mailboxId}/send-test',
      fields: [mailboxId, str('toEmail', 'To Email', { required: true, placeholder: 'name@example.com' })],
      request: (ctx, i) => ({ body: { toEmail: param<string>(ctx, i, 'toEmail').trim() } }),
    },
    {
      value: 'getUsage',
      name: 'Get Usage',
      action: 'Get a mailbox’s usage',
      description: 'Which campaigns and how many leads use the mailbox',
      method: 'GET',
      path: '/mailboxes/{mailboxId}/usage',
      fields: [mailboxId],
    },
  ],
};

/**
 * Quickly's Email Account (OAuth) resource, for the Zoho Mail accounts behind the mailboxes. Gmail
 * and Office 365 OAuth (status, permissions, disconnect) don't exist here: MailCRM sends only
 * through Zoho Mail, with the app passwords in the env file.
 */
export const emailAccount: Resource = {
  value: 'emailAccount',
  name: 'Email Account',
  operations: [
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get the mail accounts',
      description: 'SMTP and IMAP settings of every mailbox (never the password)',
      method: 'GET',
      path: '/smtp/accounts',
      output: 'list',
    },
    { value: 'get', name: 'Get', action: 'Get a mail account', description: 'One mailbox’s SMTP and IMAP settings', method: 'GET', path: '/smtp/mailboxes/{mailboxId}', fields: [mailboxId] },
    {
      value: 'diagnose',
      name: 'Diagnose',
      action: 'Diagnose a mail account',
      description: 'Step through DNS, TLS, login and a probe email, and report each stage',
      method: 'POST',
      path: '/smtp/mailboxes/{mailboxId}/diagnose',
      fields: [mailboxId, str('probeTo', 'Probe Email To', { description: 'Where the probe goes; empty sends it to the mailbox itself' })],
      request: (ctx, i) => {
        const to = param<string>(ctx, i, 'probeTo', '').trim();
        return { body: to ? { toEmail: to } : {} };
      },
    },
  ],
};
