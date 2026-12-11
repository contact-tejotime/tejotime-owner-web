import { NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeProperties } from 'n8n-workflow';
import { bool, choice, coll, ENROLLMENT, idList, idOf, INTERESTS, json, loaded, loadedMulti, locator, param, parseJson, str, text, type Resource } from '../spec';
import { campaignId, stepId } from './campaigns';

const leadId = locator('leadId', 'Lead', 'searchLeads');
const campaignLeadId = locator('campaignLeadId', 'Lead', 'searchCampaignLeads', { dependsOn: ['campaignId'] });

/** The global Leads page's filters (also what an export takes). */
const leadFilters = coll('leadFilters', 'Filters', [
  str('q', 'Search', { description: 'Part of the email address or the name' }),
  choice(
    'status',
    'Status',
    [['all', 'All'], ...ENROLLMENT, ['needs_custom_email', 'Needs Custom Email'], ['invalid', 'Invalid Address'], ['replied', 'Replied']],
    'all',
    { description: 'An enrollment status any of the lead’s campaigns has' },
  ),
  choice('interest', 'Interest', [['all', 'All'], ...INTERESTS, ['unset', 'Not Set']], 'all'),
  bool('badOnly', 'Bounced or Invalid Only', false),
]);

/** A campaign's Leads tab filters. */
const enrollmentFilters = coll('enrollmentFilters', 'Filters', [
  str('q', 'Search', { description: 'Email, name, or the company or domain custom field' }),
  choice('status', 'Status', [['all', 'All'], ...ENROLLMENT, ['needs_custom_email', 'Needs Custom Email']], 'all'),
  choice('interest', 'Interest', [['all', 'All'], ...INTERESTS, ['unset', 'Not Set']], 'all'),
  choice('opened', 'Opened', [['all', 'Either'], ['yes', 'Yes'], ['no', 'No']], 'all'),
  choice('clicked', 'Clicked', [['all', 'Either'], ['yes', 'Yes'], ['no', 'No']], 'all'),
  choice('replied', 'Replied', [['all', 'Either'], ['yes', 'Yes'], ['no', 'No']], 'all'),
  choice(
    'verification',
    'Verification',
    [
      ['all', 'All'],
      ['unverified', 'Not Checked'],
      ['pending', 'Pending'],
      ['valid', 'Valid'],
      ['invalid', 'Invalid'],
      ['catch_all', 'Catch-All'],
      ['unknown', 'Unknown'],
      ['risky', 'Risky'],
    ],
    'all',
  ),
]);

const filterQs = (name: string) => (ctx: IExecuteFunctions, i: number) => ({ qs: param<IDataObject>(ctx, i, name, {}) });

// Quickly's field names still work in a pasted lead list.
const LEAD_KEYS: Record<string, string> = { custom_data: 'customData', verification_status: 'verificationStatus' };

function leadsFromJson(ctx: IExecuteFunctions, i: number): IDataObject[] {
  const parsed = parseJson(ctx, i, param(ctx, i, 'leadsJson'), 'Leads (JSON)');
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : null;
  if (!list?.length) throw new NodeOperationError(ctx.getNode(), 'Leads (JSON) must be an array of leads, each with an email', { itemIndex: i });
  return list.map((row) => {
    const out: IDataObject = {};
    for (const [k, v] of Object.entries(row as IDataObject)) out[LEAD_KEYS[k] ?? k] = v;
    return out;
  });
}

function leadFromFields(ctx: IExecuteFunctions, i: number): IDataObject {
  const customData = parseJson(ctx, i, param(ctx, i, 'leadCustomData', ''), 'Custom Data');
  if (customData !== undefined && (typeof customData !== 'object' || Array.isArray(customData) || customData === null)) {
    throw new NodeOperationError(ctx.getNode(), 'Custom Data must be a JSON object, such as {"company": "Acme"}', { itemIndex: i });
  }
  const extra = param<IDataObject>(ctx, i, 'leadExtra', {});
  return {
    email: param<string>(ctx, i, 'leadEmail').trim(),
    ...(param<string>(ctx, i, 'leadName', '').trim() ? { name: param<string>(ctx, i, 'leadName').trim() } : {}),
    ...(customData ? { customData } : {}),
    ...extra,
  };
}

const addOptions: INodeProperties = coll('addOptions', 'Options', [
  bool('skipDuplicates', 'Skip Leads in Other Campaigns', true, { description: 'Whether to leave out leads already in any campaign (off: only this campaign’s)' }),
  bool('verifyEmails', 'Verify Emails', false, { description: 'Whether to check the addresses before sending' }),
  bool('confirmOnly', 'Dry Run', false, { description: 'Whether to only report what would be added: valid count, providers, invalid and duplicate rows' }),
]);

const importOptions: INodeProperties = coll('importOptions', 'Options', [
  bool('skipDuplicates', 'Skip Leads in Other Campaigns', true),
  bool('verifyEmails', 'Verify Emails', false),
  str('filename', 'File Name', { description: 'Shown in the import’s record; defaults to the input file’s name' }),
]);

async function csvUpload(ctx: IExecuteFunctions, i: number, withDryRun: boolean) {
  const field = param<string>(ctx, i, 'inputBinaryField', 'data');
  const meta = ctx.helpers.assertBinaryData(i, field);
  const data = await ctx.helpers.getBinaryDataBuffer(i, field);
  const options = param<IDataObject>(ctx, i, withDryRun ? 'csvOptions' : 'importOptions', {});
  return {
    qs: { ...options, filename: (options.filename as string) || meta.fileName || 'leads.csv' },
    body: data,
    contentType: 'text/csv',
  };
}

export const lead: Resource = {
  value: 'lead',
  name: 'Lead',
  operations: [
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get many leads',
      description: 'Leads across all campaigns, with filters',
      method: 'GET',
      path: '/leads/page',
      output: 'pages',
      pageSize: 500,
      fields: [leadFilters],
      request: filterQs('leadFilters'),
    },
    { value: 'get', name: 'Get', action: 'Get a lead', description: 'A lead with its campaigns and interactions', method: 'GET', path: '/leads/{leadId}', fields: [leadId] },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a lead',
      description: 'Change the name or custom data, or set every enrollment’s status',
      method: 'PATCH',
      path: '/leads/{leadId}',
      fields: [
        leadId,
        coll('leadUpdateFields', 'Update Fields', [
          str('name', 'Name'),
          json('customData', 'Custom Data (JSON)', '{}', { description: 'Replaces the custom fields, e.g. {"company": "Acme"}' }),
          choice('enrollmentStatus', 'Enrollment Status (All Campaigns)', ENROLLMENT, 'active'),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'leadUpdateFields', {}) };
        if (f.customData !== undefined) f.customData = parseJson(ctx, i, f.customData, 'Custom Data') as IDataObject;
        return { body: f };
      },
    },
    {
      value: 'delete',
      name: 'Delete',
      action: 'Delete a lead',
      description: 'Delete a lead with its enrollments, emails and replies',
      method: 'DELETE',
      path: '/leads/{leadId}',
      fields: [leadId],
    },
    {
      value: 'bulkDelete',
      name: 'Bulk Delete',
      action: 'Delete many leads',
      description: 'Delete many leads at once',
      method: 'POST',
      path: '/leads/bulk-delete',
      fields: [loadedMulti('leadIds', 'Leads', 'getLeads', { required: true, description: 'Or IDs from an expression' })],
      request: (ctx, i) => ({ body: { leadIds: idList(param(ctx, i, 'leadIds')) } }),
    },
    {
      value: 'bulkStatus',
      name: 'Bulk Set Enrollment Status',
      action: 'Set the enrollment status of many leads',
      description: 'Set the status of every enrollment of the chosen leads',
      method: 'POST',
      path: '/leads/bulk-status',
      fields: [
        loadedMulti('leadIds', 'Leads', 'getLeads', { required: true, description: 'Or IDs from an expression' }),
        choice('enrollmentStatus', 'Enrollment Status', ENROLLMENT, 'active', { required: true }),
      ],
      request: (ctx, i) => ({ body: { leadIds: idList(param(ctx, i, 'leadIds')), enrollmentStatus: param<string>(ctx, i, 'enrollmentStatus') } }),
    },
    {
      value: 'bulkRecover',
      name: 'Bulk Recover',
      action: 'Recover many leads with new emails',
      description: 'Give bounced or invalid leads a new address and restart their campaigns',
      method: 'POST',
      path: '/leads/bulk-recover',
      fields: [
        {
          displayName: 'Recoveries',
          name: 'recoverItems',
          type: 'fixedCollection',
          typeOptions: { multipleValues: true },
          placeholder: 'Add Lead',
          default: {},
          required: true,
          options: [
            {
              displayName: 'Lead',
              name: 'item',
              values: [loaded('leadId', 'Lead', 'getLeads', { required: true }), str('email', 'New Email', { required: true })],
            },
          ],
        },
        bool('verifyEmail', 'Verify Email', true, { description: 'Whether to check the new addresses first' }),
      ],
      request: (ctx, i) => {
        const items = (param<{ item?: IDataObject[] }>(ctx, i, 'recoverItems', {}).item ?? []).map((r) => ({
          leadId: String(r.leadId ?? '').trim(),
          email: String(r.email ?? '').trim(),
        }));
        return { body: { items, verifyEmail: param<boolean>(ctx, i, 'verifyEmail', true) } };
      },
    },
    {
      value: 'markReplied',
      name: 'Mark Replied',
      action: 'Mark a lead as replied',
      description: 'Record a reply from the lead in a campaign (stops its follow-ups there)',
      method: 'POST',
      path: '/leads/mark-replied',
      fields: [leadId, locator('repliedCampaignId', 'Campaign', 'searchCampaigns')],
      request: (ctx, i) => ({ body: { leadId: idOf(ctx, i, 'leadId'), campaignId: idOf(ctx, i, 'repliedCampaignId') } }),
    },
    {
      value: 'recover',
      name: 'Recover',
      action: 'Recover a lead with a new email',
      description: 'Give one lead a new address and restart its campaigns',
      method: 'POST',
      path: '/leads/{leadId}/recover',
      fields: [leadId, str('recoverEmail', 'New Email', { required: true }), bool('verifyEmail', 'Verify Email', true)],
      request: (ctx, i) => ({ body: { email: param<string>(ctx, i, 'recoverEmail').trim(), verifyEmail: param<boolean>(ctx, i, 'verifyEmail', true) } }),
    },
    {
      value: 'getHistory',
      name: 'Get History',
      action: 'Get the emails sent to a lead',
      description: 'Every email sent to the lead',
      method: 'GET',
      path: '/leads/{leadId}/history',
      output: 'list',
      fields: [leadId],
    },
    {
      value: 'getReplies',
      name: 'Get Replies',
      action: 'Get the replies of a lead',
      description: 'The lead’s replies, per campaign',
      method: 'GET',
      path: '/leads/{leadId}/replies',
      output: 'list',
      fields: [leadId],
    },
    {
      value: 'exportCsv',
      name: 'Export CSV',
      action: 'Export leads as CSV',
      description: 'Download the filtered leads as a CSV file',
      method: 'GET',
      path: '/leads/export',
      output: 'binary',
      fileName: 'leads.csv',
      fields: [leadFilters],
      request: filterQs('leadFilters'),
    },
  ],
};

export const campaignLead: Resource = {
  value: 'campaignLead',
  name: 'Campaign Lead',
  operations: [
    {
      value: 'add',
      name: 'Add',
      action: 'Add leads to a campaign',
      description: 'Add one lead, or a list, to a campaign',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads',
      fields: [
        campaignId,
        choice(
          'addMode',
          'Input',
          [
            ['fields', 'One Lead', 'Email, name and custom data from fields (one request per item)'],
            ['json', 'List (JSON)', 'An array of leads'],
          ],
          'fields',
        ),
        str('leadEmail', 'Email', { required: true, displayOptions: { show: { addMode: ['fields'] } } }),
        str('leadName', 'Name', { displayOptions: { show: { addMode: ['fields'] } } }),
        json('leadCustomData', 'Custom Data (JSON)', '', {
          description: 'Fields your emails can use as {{variables}}, e.g. {"company": "Acme"}',
          displayOptions: { show: { addMode: ['fields'] } },
        }),
        coll(
          'leadExtra',
          'Enrollment',
          [choice('status', 'Status', ENROLLMENT, 'active'), choice('interest', 'Interest', INTERESTS, 'interested')],
          { displayOptions: { show: { addMode: ['fields'] } } },
        ),
        json('leadsJson', 'Leads (JSON)', '[\n  { "email": "alice@example.com", "name": "Alice", "customData": { "company": "Acme" } }\n]', {
          required: true,
          description: 'Each lead: email, and optionally name, customData, status, interest, verificationStatus',
          displayOptions: { show: { addMode: ['json'] } },
        }),
        addOptions,
      ],
      request: (ctx, i) => ({
        qs: param<IDataObject>(ctx, i, 'addOptions', {}),
        body: param<string>(ctx, i, 'addMode', 'fields') === 'json' ? leadsFromJson(ctx, i) : [leadFromFields(ctx, i)],
      }),
    },
    {
      value: 'getAll',
      name: 'Get Many',
      action: 'Get the leads of a campaign',
      description: 'A campaign’s leads with their stage, opens, clicks and replies',
      method: 'GET',
      path: '/campaigns/{campaignId}/leads/page',
      output: 'pages',
      pageSize: 500,
      fields: [campaignId, enrollmentFilters],
      request: filterQs('enrollmentFilters'),
    },
    {
      value: 'remove',
      name: 'Remove',
      action: 'Remove a lead from a campaign',
      description: 'Take a lead out of the campaign (the lead itself stays)',
      method: 'DELETE',
      path: '/campaigns/{campaignId}/leads/{campaignLeadId}',
      fields: [campaignId, campaignLeadId],
    },
    {
      value: 'bulkRemove',
      name: 'Bulk Remove',
      action: 'Remove many leads from a campaign',
      description: 'Take many leads out of the campaign',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads/bulk-remove',
      fields: [
        campaignId,
        loadedMulti('campaignLeadIds', 'Leads', 'getCampaignLeads', {
          required: true,
          typeOptions: { loadOptionsMethod: 'getCampaignLeads', loadOptionsDependsOn: ['campaignId.value'] },
          description: 'Or IDs from an expression',
        }),
      ],
      request: (ctx, i) => ({ body: { leadIds: idList(param(ctx, i, 'campaignLeadIds')) } }),
    },
    {
      value: 'updateEnrollment',
      name: 'Update Enrollment',
      action: 'Update a lead in a campaign',
      description: 'Set the lead’s status, interest or pause in this campaign',
      method: 'PATCH',
      path: '/campaigns/{campaignId}/leads/{campaignLeadId}',
      fields: [
        campaignId,
        campaignLeadId,
        coll('enrollmentUpdateFields', 'Update Fields', [
          choice('status', 'Status', ENROLLMENT, 'active'),
          choice('interest', 'Interest', [...INTERESTS, ['clear', 'Clear']], 'interested'),
          bool('sendingPaused', 'Sending Paused', false),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'enrollmentUpdateFields', {}) };
        if (f.interest === 'clear') f.interest = null;
        return { body: f };
      },
    },
    {
      value: 'writeCustomEmail',
      name: 'Write Custom Email',
      action: 'Write a lead’s personalized email',
      description: 'Set the email a lead gets for a personalized step',
      method: 'PATCH',
      path: '/campaigns/{campaignId}/leads/{campaignLeadId}/custom-email/{stepId}',
      fields: [campaignId, campaignLeadId, stepId, str('customSubject', 'Subject'), text('customBody', 'Body', { required: true }), bool('customIsHtml', 'Is HTML', true)],
      request: (ctx, i) => ({
        body: {
          subject: param<string>(ctx, i, 'customSubject', '') || null,
          body: param<string>(ctx, i, 'customBody'),
          isHtml: param<boolean>(ctx, i, 'customIsHtml', true),
        },
      }),
    },
    {
      value: 'detectProviders',
      name: 'Detect Providers',
      action: 'Detect the leads’ email providers',
      description: 'Look up each lead’s mail provider from DNS',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads/detect-providers',
      fields: [campaignId],
    },
    {
      value: 'verifyEmails',
      name: 'Verify Emails',
      action: 'Verify the campaign’s lead emails',
      description: 'Check the addresses in the background',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads/verify',
      fields: [campaignId, bool('reverify', 'Check Again', false, { description: 'Whether to recheck addresses that already have a result' })],
      request: (ctx, i) => ({ qs: { reverify: param<boolean>(ctx, i, 'reverify', false) } }),
    },
    {
      value: 'verificationStatus',
      name: 'Get Verification Status',
      action: 'Get the verification counts',
      description: 'How many leads are valid, invalid, risky… and whether a check is running',
      method: 'GET',
      path: '/campaigns/{campaignId}/leads/verification-status',
      fields: [campaignId],
    },
    {
      value: 'exportCsv',
      name: 'Export CSV',
      action: 'Export the campaign’s leads as CSV',
      description: 'Download the filtered leads as a CSV file',
      method: 'GET',
      path: '/campaigns/{campaignId}/leads/export',
      output: 'binary',
      fileName: 'campaign-leads.csv',
      fields: [campaignId, enrollmentFilters],
      request: filterQs('enrollmentFilters'),
    },
    {
      value: 'importCsv',
      name: 'Import CSV',
      action: 'Import leads from a CSV file',
      description: 'Add the leads in a CSV file (an email column, then any custom fields)',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads/import',
      fields: [
        campaignId,
        str('inputBinaryField', 'Input Binary Field', { default: 'data', required: true, hint: 'The binary field holding the CSV file' }),
        coll('csvOptions', 'Options', [
          bool('skipDuplicates', 'Skip Leads in Other Campaigns', true),
          bool('verifyEmails', 'Verify Emails', false),
          bool('confirmOnly', 'Dry Run', false, { description: 'Whether to only report what the file holds: valid rows, providers, invalid and duplicate rows' }),
          str('filename', 'File Name'),
        ]),
      ],
      request: (ctx, i) => csvUpload(ctx, i, true),
    },
    {
      value: 'importCsvAsync',
      name: 'Start Background Import',
      action: 'Import a large CSV in the background',
      description: 'Queue a CSV import (large files); follow it with Get Import Status',
      method: 'POST',
      path: '/campaigns/{campaignId}/leads/import/async',
      fields: [campaignId, str('inputBinaryField', 'Input Binary Field', { default: 'data', required: true, hint: 'The binary field holding the CSV file' }), importOptions],
      request: (ctx, i) => csvUpload(ctx, i, false),
    },
    {
      value: 'getImportStatus',
      name: 'Get Import Status',
      action: 'Get a background import’s progress',
      description: 'Rows done, leads added, and errors of a background import',
      method: 'GET',
      path: '/campaigns/{campaignId}/leads/import/{importJobId}',
      fields: [campaignId, str('importJobId', 'Import Job ID', { required: true })],
    },
  ],
};
