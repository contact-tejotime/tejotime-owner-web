import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { bool, choice, coll, day, idList, loaded, locator, num, param, str, type Resource } from '../spec';

const emailLogId = locator('emailLogId', 'Sent Email', 'searchSentEmails');

const scheduleFilters = (ahead: boolean) =>
  coll(ahead ? 'scheduledFilters' : 'sentFilters', 'Filters', [
    ahead
      ? num('daysAhead', 'Days Ahead', 30, { typeOptions: { minValue: 0, maxValue: 3650 }, description: '0: everything planned' })
      : num('daysBack', 'Days Back', 30, { typeOptions: { minValue: 0, maxValue: 3650 }, description: '0: all history' }),
    loaded('campaignId', 'Campaign', 'getCampaigns'),
    str('q', 'Search', { description: 'Lead email, name or subject' }),
    bool('includeBody', 'Include Body', false),
    ...(ahead ? [] : [bool('includeEvents', 'Include Opens and Clicks', false)]),
  ]);

export const schedule: Resource = {
  value: 'schedule',
  name: 'Schedule',
  operations: [
    {
      value: 'getSent',
      name: 'Get Sent',
      action: 'Get sent emails',
      description: 'Emails sent across campaigns, newest first',
      method: 'GET',
      path: '/schedule/sent',
      output: 'offset',
      pageSize: 1000,
      fields: [scheduleFilters(false)],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'sentFilters', {}) }),
    },
    {
      value: 'getScheduled',
      name: 'Get Scheduled',
      action: 'Get scheduled emails',
      description: 'Planned sends across campaigns, soonest first',
      method: 'GET',
      path: '/schedule/scheduled',
      output: 'offset',
      pageSize: 1000,
      fields: [scheduleFilters(true)],
      request: (ctx, i) => ({ qs: param<IDataObject>(ctx, i, 'scheduledFilters', {}) }),
    },
    {
      value: 'getSentEmail',
      name: 'Get Sent Email',
      action: 'Get a sent email',
      description: 'One sent email with its content, opens and clicks',
      method: 'GET',
      path: '/schedule/sent/{emailLogId}',
      fields: [emailLogId],
    },
    {
      value: 'getScheduledEmail',
      name: 'Get Scheduled Email',
      action: 'Get a scheduled email',
      description: 'One planned send with the content it will have',
      method: 'GET',
      path: '/schedule/scheduled/{slotId}',
      fields: [str('slotId', 'Scheduled Email ID', { required: true, description: 'The id of a row from Get Scheduled' })],
    },
    { value: 'getStats', name: 'Get Stats', action: 'Get schedule stats', description: 'Sent and scheduled counts', method: 'GET', path: '/schedule/stats' },
    {
      value: 'validateQueue',
      name: 'Validate Queue',
      action: 'Validate the queue',
      description: 'Check the planned sends against windows, caps and gaps',
      method: 'POST',
      path: '/schedule/validate-queue',
    },
    {
      value: 'recalculateAll',
      name: 'Recalculate All',
      action: 'Recalculate every campaign queue',
      description: 'Plan every campaign’s sends again',
      method: 'POST',
      path: '/schedule/recalculate-all',
      fields: [bool('recalculateSync', 'Wait for It', false, { description: 'Whether to answer only when the plan is rebuilt (otherwise it runs in the background)' })],
      request: (ctx, i) => ({ qs: { sync: param<boolean>(ctx, i, 'recalculateSync', false) } }),
    },
    {
      value: 'recordOpen',
      name: 'Record Open',
      action: 'Record an open',
      description: 'Development mode only: count an open of a sent email',
      method: 'POST',
      path: '/schedule/sent/{emailLogId}/open',
      fields: [emailLogId, str('eventIp', 'IP Address')],
      request: (ctx, i) => ({ body: param<string>(ctx, i, 'eventIp', '').trim() ? { ip: param<string>(ctx, i, 'eventIp').trim() } : {} }),
    },
    {
      value: 'recordClick',
      name: 'Record Click',
      action: 'Record a click',
      description: 'Development mode only: count a click in a sent email',
      method: 'POST',
      path: '/schedule/sent/{emailLogId}/click',
      fields: [emailLogId, str('eventIp', 'IP Address')],
      request: (ctx, i) => ({ body: param<string>(ctx, i, 'eventIp', '').trim() ? { ip: param<string>(ctx, i, 'eventIp').trim() } : {} }),
    },
  ],
};

export const status: Resource = {
  value: 'status',
  name: 'Status',
  operations: [
    {
      value: 'getStatus',
      name: 'Get App Status',
      action: 'Get the sending status',
      description: 'Test mode, the next send, the scheduler and the strategy',
      method: 'GET',
      path: '/schedule/status',
    },
    {
      value: 'getSystemHealth',
      name: 'Get System Health',
      action: 'Get the health checks',
      description: 'Mailboxes, sending, tracking, the Unibox, AI and verification',
      method: 'GET',
      path: '/health',
      fields: [bool('refresh', 'Check Now', false, { description: 'Whether to run the checks again instead of using the last minute’s result' })],
      request: (ctx, i) => ({ qs: param<boolean>(ctx, i, 'refresh', false) ? { refresh: true } : {} }),
    },
  ],
};

const range = [
  str('startDate', 'Start Date', { required: true, placeholder: '2026-01-01' }),
  str('endDate', 'End Date', { required: true, placeholder: '2026-01-31' }),
];

const rangeOptions = coll('analyticsOptions', 'Options', [
  str('tz', 'Time Zone', { placeholder: 'Asia/Kolkata', description: 'Days are counted on this clock' }),
  str('campaignId', 'Campaign IDs', { description: 'Only these campaigns (at most 50), separated by commas' }),
]);

function rangeQs(ctx: IExecuteFunctions, i: number): IDataObject {
  const o = param<IDataObject>(ctx, i, 'analyticsOptions', {});
  const ids = idList(o.campaignId);
  return {
    startDate: day(ctx, i, param(ctx, i, 'startDate'), 'Start Date'),
    endDate: day(ctx, i, param(ctx, i, 'endDate'), 'End Date'),
    ...(o.tz ? { tz: o.tz } : {}),
    ...(ids.length ? { campaignId: ids.join(',') } : {}),
  };
}

/** Not in Quickly's node: the Analytics page's numbers, for reports. */
export const analytics: Resource = {
  value: 'analytics',
  name: 'Analytics',
  operations: [
    {
      value: 'getDaily',
      name: 'Get Daily',
      action: 'Get analytics per day and campaign',
      description: 'Sent, opens, clicks and replies per day and campaign; one item for each day a campaign had activity',
      method: 'GET',
      path: '/analytics/daily',
      output: 'list',
      fields: [...range, rangeOptions],
      request: (ctx, i) => ({ qs: rangeQs(ctx, i) }),
    },
    {
      value: 'getSummary',
      name: 'Get Summary',
      action: 'Get the daily totals',
      description: 'Sent, opens, clicks and replies per day, campaigns combined; one item for each day with activity',
      method: 'GET',
      path: '/analytics/summary',
      output: 'list',
      fields: [...range, rangeOptions],
      request: (ctx, i) => ({ qs: rangeQs(ctx, i) }),
    },
    {
      value: 'getLeadTotals',
      name: 'Get Lead Totals',
      action: 'Get how many leads were emailed',
      description: 'How many different leads were emailed in the period',
      method: 'GET',
      path: '/analytics/leads',
      fields: [...range, rangeOptions],
      request: (ctx, i) => ({ qs: rangeQs(ctx, i) }),
    },
    {
      value: 'getCampaigns',
      name: 'Get Campaigns',
      action: 'Get analytics per campaign',
      description: 'The campaign table: leads, sent, pending, replies and rates',
      method: 'GET',
      path: '/analytics/campaigns',
      output: 'pages',
      pageSize: 200,
      fields: [
        ...range,
        rangeOptions,
        coll('campaignTableOptions', 'Table', [
          str('search', 'Search'),
          choice('sort', 'Sort By', [['sent', 'Sent'], ['replies', 'Replies'], ['clicks', 'Clicks'], ['name', 'Name']], 'sent'),
        ]),
      ],
      request: (ctx, i) => ({ qs: { ...rangeQs(ctx, i), ...param<IDataObject>(ctx, i, 'campaignTableOptions', {}) } }),
    },
  ],
};
