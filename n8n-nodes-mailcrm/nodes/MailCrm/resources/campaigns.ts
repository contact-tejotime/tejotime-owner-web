import type { IDataObject, IExecuteFunctions, INodeProperties } from 'n8n-workflow';
import { bool, choice, coll, idList, idOf, loadedMulti, locator, multi, num, param, str, text, WEEKDAYS, type Resource } from '../spec';

const campaignId = locator('campaignId', 'Campaign', 'searchCampaigns');
const stepId = locator('stepId', 'Step', 'searchSteps', { dependsOn: ['campaignId'] });
const variantId = locator('variantId', 'Variant', 'searchVariants', { dependsOn: ['campaignId', 'stepId'] });

/** The settings a campaign is created or changed with (Quickly's whitelist, in MailCRM's names). */
const campaignSettings: INodeProperties[] = [
  multi('sendingDays', 'Sending Days', WEEKDAYS, { description: 'Days emails go out, in the campaign’s time zone. New campaigns: Monday to Friday.' }),
  str('sendingHoursStart', 'Sending Hours Start', { placeholder: '09:00', description: '24-hour time' }),
  str('sendingHoursEnd', 'Sending Hours End', { placeholder: '17:00', description: '24-hour time; 24:00 is the end of the day' }),
  str('timezone', 'Time Zone', { placeholder: 'Asia/Kolkata', description: 'IANA name; empty uses the server’s' }),
  bool('stopOnReply', 'Stop on Reply', true),
  bool('paused', 'Paused', false),
  num('priority', 'Priority', 0, { typeOptions: { minValue: 0 }, description: 'Lower sends first when the scheduling strategy is Priority' }),
  bool('trackOpens', 'Track Opens', false),
  bool('trackClicks', 'Track Clicks', false),
  bool('addUnsubscribeHeader', 'Add Unsubscribe Header', true),
  bool('addOneClickUnsubscribe', 'Add One-Click Unsubscribe', true, { description: 'Needs the unsubscribe header' }),
  bool('sendFirstAsText', 'Send First Email as Text', false),
  bool('sendAllAsText', 'Send All Emails as Text', false),
  choice(
    'customSequenceMode',
    'Personalized Steps Release',
    [
      ['wait_for_all', 'Wait for All', 'A lead starts once all its personalized emails are written'],
      ['asap', 'As Soon as Possible', 'A lead starts with its first written email'],
    ],
    'wait_for_all',
  ),
];

function campaignBody(values: IDataObject): IDataObject {
  const body: IDataObject = { ...values };
  if (Array.isArray(body.sendingDays)) body.sendingDays = (body.sendingDays as string[]).map(Number);
  if (body.mailboxIds !== undefined) body.mailboxIds = idList(body.mailboxIds);
  for (const k of ['sendingHoursStart', 'sendingHoursEnd']) if (body[k] === '') delete body[k];
  if (body.timezone === '') body.timezone = null;
  return body;
}

/** Preview and test-send: which step, as which lead, with which variant, and unsaved changes to try. */
const previewFields: INodeProperties[] = [
  campaignId,
  stepId,
  locator('previewLeadId', 'As Lead', 'searchCampaignLeads', {
    required: false,
    dependsOn: ['campaignId'],
    description: 'Fills the variables from this lead; empty shows placeholders',
  }),
  locator('previewVariantId', 'Variant', 'searchVariants', {
    required: false,
    dependsOn: ['campaignId', 'stepId'],
    description: 'Empty uses the step’s own content',
  }),
  coll('overrides', 'Overrides', [
    str('subjectOverride', 'Subject'),
    text('bodyOverride', 'Body'),
    bool('isHtmlOverride', 'Is HTML', true),
    str('previewTextOverride', 'Preview Text'),
  ]),
];

function previewBody(ctx: IExecuteFunctions, i: number): IDataObject {
  const leadId = idOf(ctx, i, 'previewLeadId');
  const variant = idOf(ctx, i, 'previewVariantId');
  return {
    stepId: idOf(ctx, i, 'stepId'),
    ...(leadId ? { leadId } : {}),
    ...(variant ? { variantId: variant } : {}),
    ...param<IDataObject>(ctx, i, 'overrides', {}),
  };
}

export const campaign: Resource = {
  value: 'campaign',
  name: 'Campaign',
  operations: [
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get many campaigns',
      description: 'List campaigns, with their stats',
      method: 'GET',
      path: '/campaigns',
      output: 'pages',
      pageSize: 200,
      fields: [
        coll('filters', 'Filters', [
          str('search', 'Search', { description: 'Part of the name' }),
          choice('sort', 'Sort By', [['priority', 'Priority'], ['name', 'Name'], ['created', 'Newest']], 'priority'),
        ]),
      ],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'filters', {}) }),
    },
    { value: 'get', name: 'Get', action: 'Get a campaign', description: 'Get one campaign', method: 'GET', path: '/campaigns/{campaignId}', fields: [campaignId] },
    {
      value: 'create',
      name: 'Create',
      action: 'Create a campaign',
      description: 'Create a campaign',
      method: 'POST',
      path: '/campaigns',
      fields: [
        str('name', 'Name', { required: true }),
        loadedMulti('mailboxIds', 'Mailboxes', 'getMailboxes', { description: 'Mailboxes it sends from' }),
        coll('additionalFields', 'Additional Fields', campaignSettings),
      ],
      request: (ctx, i) => ({
        body: campaignBody({
          name: param<string>(ctx, i, 'name'),
          mailboxIds: param<string[]>(ctx, i, 'mailboxIds', []),
          ...param<IDataObject>(ctx, i, 'additionalFields', {}),
        }),
      }),
    },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a campaign',
      description: 'Change a campaign’s settings',
      method: 'PATCH',
      path: '/campaigns/{campaignId}',
      fields: [
        campaignId,
        coll('updateFields', 'Update Fields', [
          str('name', 'Name'),
          loadedMulti('mailboxIds', 'Mailboxes', 'getMailboxes', { description: 'Replaces the campaign’s mailboxes' }),
          ...campaignSettings,
        ]),
      ],
      request: (ctx, i) => ({ body: campaignBody(param<IDataObject>(ctx, i, 'updateFields', {})) }),
    },
    { value: 'delete', name: 'Delete', action: 'Delete a campaign', description: 'Delete a campaign and its enrollments', method: 'DELETE', path: '/campaigns/{campaignId}', fields: [campaignId] },
    {
      value: 'duplicate',
      name: 'Duplicate',
      action: 'Duplicate a campaign',
      description: 'Copy a campaign’s settings, mailboxes and steps (not its leads)',
      method: 'POST',
      path: '/campaigns/{campaignId}/duplicate',
      fields: [campaignId],
    },
    {
      value: 'reorder',
      name: 'Reorder',
      action: 'Set the campaign priority order',
      description: 'Set the priority order, first sends first',
      method: 'POST',
      path: '/campaigns/reorder',
      fields: [
        str('campaignIds', 'Campaign IDs in Order', {
          required: true,
          placeholder: 'id-1, id-2, id-3',
          description: 'Separated by commas or new lines, or an array from an expression',
        }),
      ],
      request: (ctx, i) => ({ body: { campaignIds: idList(param(ctx, i, 'campaignIds')) } }),
    },
    {
      value: 'hasLeads',
      name: 'Has Leads',
      action: 'Check whether any campaign has leads',
      description: 'Whether any campaign has enrolled leads',
      method: 'GET',
      path: '/campaigns/has-leads',
    },
    {
      value: 'getQueue',
      name: 'Get Queue',
      action: 'Get the campaign queue',
      description: 'Upcoming sends, in order',
      method: 'GET',
      path: '/campaigns/{campaignId}/queue',
      output: 'pages',
      pageSize: 500,
      fields: [campaignId, coll('queueFilters', 'Filters', [str('leadEmail', 'Lead Email')])],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'queueFilters', {}) }),
    },
    {
      value: 'getQueueSummary',
      name: 'Get Queue Summary',
      action: 'Get the campaign queue summary',
      description: 'Load per day and per mailbox, and leads not fully scheduled',
      method: 'GET',
      path: '/campaigns/{campaignId}/queue/summary',
      fields: [campaignId],
    },
    {
      value: 'getSent',
      name: 'Get Sent',
      action: 'Get emails the campaign sent',
      description: 'Sent emails with their opens, clicks and replies',
      method: 'GET',
      path: '/campaigns/{campaignId}/sent/page',
      output: 'pages',
      pageSize: 500,
      fields: [
        campaignId,
        coll('sentFilters', 'Filters', [
          choice(
            'filter',
            'Show',
            [
              ['all', 'All'],
              ['opened', 'Opened'],
              ['clicked', 'Clicked'],
              ['replied', 'Replied'],
              ['interested', 'Interested'],
              ['not_opened', 'Not Opened'],
              ['bounced', 'Bounced'],
              ['unsubscribed', 'Unsubscribed'],
            ],
            'all',
          ),
          str('leadEmail', 'Lead Email'),
        ]),
      ],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'sentFilters', {}) }),
    },
    {
      value: 'recalculateQueue',
      name: 'Recalculate Queue',
      action: 'Recalculate the campaign queue',
      description: 'Plan this campaign’s sends again',
      method: 'POST',
      path: '/campaigns/{campaignId}/recalculate-queue',
      fields: [campaignId],
    },
    {
      value: 'reconcilePersonalized',
      name: 'Reconcile Personalized Steps',
      action: 'Reconcile personalized steps',
      description: 'Recheck which leads still need a personalized email written',
      method: 'POST',
      path: '/campaigns/{campaignId}/reconcile-personalized',
      fields: [campaignId],
    },
    {
      value: 'getAnalyticsSteps',
      name: 'Get Step Analytics',
      action: 'Get analytics per step',
      description: 'Sends, opens, clicks and replies per step and variant',
      method: 'GET',
      path: '/campaigns/{campaignId}/analytics/steps',
      fields: [campaignId],
    },
    {
      value: 'previewEmail',
      name: 'Preview Email',
      action: 'Preview a campaign email',
      description: 'Render a step as a lead would get it',
      method: 'POST',
      path: '/campaigns/{campaignId}/preview',
      fields: previewFields,
      request: (ctx, i) => ({ body: previewBody(ctx, i) }),
    },
    {
      value: 'sendTestEmail',
      name: 'Send Test Email',
      action: 'Send a test email',
      description: 'Send a step to an address, marked [TEST], from the campaign’s first mailbox',
      method: 'POST',
      path: '/campaigns/{campaignId}/send-test',
      fields: [...previewFields, str('toEmail', 'To Email', { required: true, placeholder: 'name@example.com' })],
      request: (ctx, i) => ({ body: { ...previewBody(ctx, i), toEmail: param<string>(ctx, i, 'toEmail').trim() } }),
    },
  ],
};

const stepContent: INodeProperties[] = [
  str('subject', 'Subject', { description: 'Empty: a reply in the same thread as the email before' }),
  bool('isHtml', 'Is HTML', true),
  str('previewText', 'Preview Text', { description: 'The line inboxes show after the subject; at most 150 characters' }),
];

export const step: Resource = {
  value: 'step',
  name: 'Sequence Step',
  operations: [
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get the steps of a campaign',
      description: 'The campaign’s steps in order',
      method: 'GET',
      path: '/campaigns/{campaignId}/steps',
      output: 'list',
      fields: [campaignId],
    },
    {
      value: 'create',
      name: 'Create',
      action: 'Add a step',
      description: 'Add a step at the end of the sequence',
      method: 'POST',
      path: '/campaigns/{campaignId}/steps',
      fields: [
        campaignId,
        choice(
          'sequenceType',
          'Type',
          [
            ['standard', 'Standard', 'The same email for every lead, with variables'],
            ['personalized', 'Personalized', 'An email written for each lead, with a fallback'],
          ],
          'standard',
        ),
        text('body', 'Body', { displayOptions: { show: { sequenceType: ['standard'] } } }),
        num('waitDays', 'Wait Days', 0, { typeOptions: { minValue: 0, maxValue: 365 }, description: 'Sending days after the step before' }),
        coll('stepFields', 'Additional Fields', [...stepContent, str('fallbackSubject', 'Fallback Subject'), text('fallbackBody', 'Fallback Body')]),
      ],
      request: (ctx, i) => {
        const type = param<string>(ctx, i, 'sequenceType', 'standard');
        return {
          body: {
            sequenceType: type,
            body: type === 'standard' ? param<string>(ctx, i, 'body', '') : '',
            waitDays: param<number>(ctx, i, 'waitDays', 0),
            ...param<IDataObject>(ctx, i, 'stepFields', {}),
          },
        };
      },
    },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a step',
      description: 'Change a step',
      method: 'PATCH',
      path: '/campaigns/{campaignId}/steps/{stepId}',
      fields: [
        campaignId,
        stepId,
        coll('stepUpdateFields', 'Update Fields', [
          text('body', 'Body'),
          num('waitDays', 'Wait Days', 0, { typeOptions: { minValue: 0, maxValue: 365 } }),
          ...stepContent,
          choice('sequenceType', 'Type', [['standard', 'Standard'], ['personalized', 'Personalized']], 'standard'),
          str('fallbackSubject', 'Fallback Subject'),
          text('fallbackBody', 'Fallback Body'),
        ]),
      ],
      request: (ctx, i) => ({ body: param<IDataObject>(ctx, i, 'stepUpdateFields', {}) }),
    },
    { value: 'delete', name: 'Delete', action: 'Delete a step', description: 'Delete a step', method: 'DELETE', path: '/campaigns/{campaignId}/steps/{stepId}', fields: [campaignId, stepId] },
    {
      value: 'useFallback',
      name: 'Use Fallback for Remaining',
      action: 'Use the fallback for leads not yet written',
      description: 'Personalized step: leads without their own email get the fallback',
      method: 'POST',
      path: '/campaigns/{campaignId}/steps/{stepId}/use-fallback',
      fields: [campaignId, stepId],
      request: () => ({ body: {} }),
    },
  ],
};

const variantContent: INodeProperties[] = [
  str('label', 'Label'),
  str('subject', 'Subject'),
  bool('isHtml', 'Is HTML', true),
  str('previewText', 'Preview Text'),
  bool('enabled', 'Enabled', true),
];

export const variant: Resource = {
  value: 'variant',
  name: 'Step Variant',
  operations: [
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get the variants of a step',
      description: 'A step’s A/B variants',
      method: 'GET',
      path: '/campaigns/{campaignId}/steps/{stepId}/variants',
      output: 'list',
      fields: [campaignId, stepId],
    },
    {
      value: 'create',
      name: 'Create',
      action: 'Create a variant',
      description: 'Add an A/B variant to a standard step',
      method: 'POST',
      path: '/campaigns/{campaignId}/steps/{stepId}/variants',
      fields: [campaignId, stepId, text('variantBody', 'Body', { required: true }), coll('variantFields', 'Additional Fields', variantContent)],
      request: (ctx, i) => ({ body: { body: param<string>(ctx, i, 'variantBody'), ...param<IDataObject>(ctx, i, 'variantFields', {}) } }),
    },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a variant',
      description: 'Change a variant, or switch it on or off',
      method: 'PATCH',
      path: '/campaigns/{campaignId}/steps/{stepId}/variants/{variantId}',
      fields: [campaignId, stepId, variantId, coll('variantUpdateFields', 'Update Fields', [text('body', 'Body'), ...variantContent])],
      request: (ctx, i) => ({ body: param<IDataObject>(ctx, i, 'variantUpdateFields', {}) }),
    },
    {
      value: 'delete',
      name: 'Delete',
      action: 'Delete a variant',
      description: 'Delete a variant',
      method: 'DELETE',
      path: '/campaigns/{campaignId}/steps/{stepId}/variants/{variantId}',
      fields: [campaignId, stepId, variantId],
    },
  ],
};

export { campaignId, stepId };
