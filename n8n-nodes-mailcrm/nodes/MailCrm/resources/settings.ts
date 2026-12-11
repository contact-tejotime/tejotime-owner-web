import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { bool, choice, coll, idList, loaded, loadedMulti, locator, num, param, str, type Resource } from '../spec';

const webhookId = locator('webhookId', 'Webhook', 'searchWebhooks');
const knownIpId = locator('knownIpId', 'Known IP', 'searchKnownIps');
const featureId = loaded('featureId', 'AI Feature', 'getAiFeatures', { default: 'reply_classifier', required: true });

const values = (v: unknown) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** The AI fields a test or a save takes; empty ones are left out (a saved key is kept). */
function aiFields(ctx: IExecuteFunctions, i: number, name: string): IDataObject {
  const out: IDataObject = {};
  for (const [k, v] of Object.entries(param<IDataObject>(ctx, i, name, {}))) if (v !== '') out[k] = v;
  return out;
}

export const account: Resource = {
  value: 'account',
  name: 'Account',
  operations: [
    {
      value: 'getApiKey',
      name: 'Get API Key',
      action: 'Get the API key in use',
      description: 'The key this node uses: its name, scopes, expiry and last use',
      method: 'GET',
      path: '/me',
    },
  ],
};

export const settings: Resource = {
  value: 'settings',
  name: 'Settings',
  operations: [
    { value: 'getSchedulingStrategy', name: 'Get Scheduling Strategy', action: 'Get the scheduling strategy', description: 'Priority or round robin', method: 'GET', path: '/settings/scheduling-strategy' },
    {
      value: 'setSchedulingStrategy',
      name: 'Set Scheduling Strategy',
      action: 'Set the scheduling strategy',
      description: 'How campaigns share the mailboxes’ daily capacity',
      method: 'POST',
      path: '/settings/scheduling-strategy',
      fields: [
        choice(
          'schedulingStrategy',
          'Strategy',
          [
            ['priority', 'Priority', 'Higher-priority campaigns fill the capacity first'],
            ['round_robin', 'Round Robin', 'Campaigns take turns'],
          ],
          'priority',
        ),
      ],
      request: (ctx, i) => ({ body: { schedulingStrategy: param<string>(ctx, i, 'schedulingStrategy') } }),
    },
    { value: 'getTimeOffset', name: 'Get Time Offset', action: 'Get the time offset', description: 'Days the clock is moved (testing)', method: 'GET', path: '/settings/time-offset' },
    {
      value: 'setTimeOffset',
      name: 'Set Time Offset',
      action: 'Set the time offset',
      description: 'Move the clock by whole days (testing)',
      method: 'POST',
      path: '/settings/time-offset',
      fields: [num('timeOffsetDays', 'Days', 0, { typeOptions: { minValue: -3650, maxValue: 3650 } })],
      request: (ctx, i) => ({ body: { timeOffsetDays: param<number>(ctx, i, 'timeOffsetDays', 0) } }),
    },
    { value: 'getTestMode', name: 'Get Test Mode', action: 'Get test mode', description: 'Whether sends are only simulated', method: 'GET', path: '/settings/test-mode' },
    {
      value: 'setTestMode',
      name: 'Set Test Mode',
      action: 'Switch test mode',
      description: 'On: emails are simulated and recorded, and nothing is delivered',
      method: 'POST',
      path: '/settings/test-mode',
      fields: [bool('testMode', 'Test Mode', false)],
      request: (ctx, i) => ({ body: { testMode: param<boolean>(ctx, i, 'testMode', false) } }),
    },
    { value: 'getServerInfo', name: 'Get Server Info', action: 'Get the server info', description: 'Version, mode, addresses and the CNAME target', method: 'GET', path: '/settings/server-info' },
    {
      value: 'verifyTrackingDomain',
      name: 'Verify Tracking Domain',
      action: 'Verify a tracking hostname',
      description: 'Check that the hostname reaches this server over HTTPS',
      method: 'GET',
      path: '/settings/verify-tracking-domain',
      fields: [str('domain', 'Hostname', { required: true, placeholder: 'track.yourdomain.com' })],
      request: (ctx, i) => ({ qs: { domain: param<string>(ctx, i, 'domain').trim() } }),
    },
    { value: 'getMcpSetup', name: 'Get MCP Setup', action: 'Get the MCP setup', description: 'The MCP endpoint, its tools and a client config', method: 'GET', path: '/settings/mcp-setup' },
    { value: 'listKnownIps', name: 'Get Known IPs', action: 'Get the known IPs', description: 'Addresses whose opens and clicks are not counted, and yours', method: 'GET', path: '/settings/known-ips' },
    {
      value: 'addKnownIp',
      name: 'Add Known IP',
      action: 'Add a known IP',
      description: 'Stop counting opens and clicks from an address',
      method: 'POST',
      path: '/settings/known-ips',
      fields: [str('ipAddress', 'IP Address', { required: true }), bool('permanent', 'Permanent', true, { description: 'Whether to keep it (otherwise it expires after 7 days)' })],
      request: (ctx, i) => ({ body: { ipAddress: param<string>(ctx, i, 'ipAddress').trim(), permanent: param<boolean>(ctx, i, 'permanent', true) } }),
    },
    { value: 'deleteKnownIp', name: 'Delete Known IP', action: 'Delete a known IP', description: 'Count an address’s opens and clicks again', method: 'DELETE', path: '/settings/known-ips/{knownIpId}', fields: [knownIpId] },
    {
      value: 'heartbeatKnownIp',
      name: 'Known IP Heartbeat',
      action: 'Register the caller’s IP',
      description: 'Add the address n8n calls from, for 7 days',
      method: 'POST',
      path: '/settings/known-ips/heartbeat',
    },
    { value: 'getAiSettings', name: 'Get AI Settings', action: 'Get every AI feature', description: 'Every AI feature and its settings (keys masked)', method: 'GET', path: '/settings/ai' },
    { value: 'getAiFeature', name: 'Get AI Feature', action: 'Get an AI feature', description: 'One AI feature', method: 'GET', path: '/settings/ai/{featureId}', fields: [featureId] },
    {
      value: 'updateAiFeature',
      name: 'Update AI Feature',
      action: 'Update an AI feature',
      description: 'Provider, model and key; it switches on only once tested',
      method: 'POST',
      path: '/settings/ai/{featureId}',
      fields: [
        featureId,
        bool('aiEnabled', 'Enabled', false),
        coll('aiSaveFields', 'Fields', [
          loaded('provider', 'Provider', 'getAiProviders'),
          str('model', 'Model'),
          str('apiKey', 'API Key', { typeOptions: { password: true }, description: 'Empty keeps the saved key' }),
          str('endpoint', 'Endpoint', { description: 'For providers that need one (Azure, Ollama, LM Studio…)' }),
        ]),
      ],
      request: (ctx, i) => ({ body: { enabled: param<boolean>(ctx, i, 'aiEnabled', false), provider: '', model: '', ...aiFields(ctx, i, 'aiSaveFields') } }),
    },
    {
      value: 'verifyAiFeature',
      name: 'Test AI Feature',
      action: 'Test an AI feature',
      description: 'Call the provider with the saved settings, or with these',
      method: 'POST',
      path: '/settings/ai/{featureId}/verify',
      fields: [
        featureId,
        coll('aiTestFields', 'Fields', [
          loaded('provider', 'Provider', 'getAiProviders'),
          str('model', 'Model'),
          str('apiKey', 'API Key', { typeOptions: { password: true } }),
          str('endpoint', 'Endpoint'),
        ]),
      ],
      request: (ctx, i) => ({ body: aiFields(ctx, i, 'aiTestFields') }),
    },
    { value: 'listAiProviders', name: 'Get AI Providers', action: 'Get the AI providers', description: 'Providers MailCRM can use', method: 'GET', path: '/settings/ai/providers' },
    {
      value: 'listAiModels',
      name: 'Get AI Models',
      action: 'Get a provider’s models',
      description: 'The models a provider offers (the key travels in the body, not the URL)',
      method: 'POST',
      path: '/settings/ai/providers/{aiProvider}/models',
      fields: [
        loaded('aiProvider', 'Provider', 'getAiProviders', { required: true }),
        coll('aiModelFields', 'Fields', [
          str('apiKey', 'API Key', { typeOptions: { password: true }, description: 'Empty uses the saved key' }),
          str('endpoint', 'Endpoint'),
        ]),
      ],
      request: (ctx, i) => ({ body: aiFields(ctx, i, 'aiModelFields') }),
    },
    { value: 'getEmailVerification', name: 'Get Email Verification', action: 'Get the verification settings', description: 'Built-in or custom address checks', method: 'GET', path: '/settings/email-verification' },
    {
      value: 'updateEmailVerification',
      name: 'Update Email Verification',
      action: 'Update the verification settings',
      description: 'Switch address checks on or off, and how they run',
      method: 'POST',
      path: '/settings/email-verification',
      fields: [
        bool('verifyEnabled', 'Enabled', false),
        choice('verifyProvider', 'Provider', [['mailtester', 'Mailtester Ninja'], ['custom', 'Custom API']], 'mailtester'),
        coll('verifyFields', 'Fields', [
          str('apiKey', 'API Key', { typeOptions: { password: true }, description: 'Mailtester Ninja; empty keeps the saved key' }),
          str('customUrl', 'Custom URL', { placeholder: 'https://api.example.com/check?email={email}' }),
          choice('customMethod', 'Custom Method', [['GET', 'GET'], ['POST', 'POST']], 'GET'),
          str('customFieldPath', 'Result Field Path', { placeholder: 'data.status' }),
          str('customValidValues', 'Good Values', { description: 'Separated by commas' }),
          str('customInvalidValues', 'Bad Values', { description: 'Separated by commas' }),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'verifyFields', {}) };
        for (const k of ['customValidValues', 'customInvalidValues']) if (f[k] !== undefined) f[k] = values(f[k]);
        if (f.apiKey === '') delete f.apiKey;
        return { body: { enabled: param<boolean>(ctx, i, 'verifyEnabled', false), provider: param<string>(ctx, i, 'verifyProvider', 'mailtester'), ...f } };
      },
    },
    {
      value: 'testEmailVerification',
      name: 'Test Email Verification',
      action: 'Test the built-in verification',
      description: 'Check the Mailtester Ninja key (saved, or this one)',
      method: 'POST',
      path: '/settings/email-verification/test',
      fields: [str('testApiKey', 'API Key', { typeOptions: { password: true }, description: 'Empty tests the saved key' })],
      request: (ctx, i) => ({ body: param<string>(ctx, i, 'testApiKey', '').trim() ? { apiKey: param<string>(ctx, i, 'testApiKey').trim() } : {} }),
    },
    {
      value: 'testEmailVerificationCustom',
      name: 'Test Custom Verification',
      action: 'Test a custom verification API',
      description: 'Run a custom API on up to 20 addresses without saving it',
      method: 'POST',
      path: '/settings/email-verification/test-custom',
      fields: [
        str('customTestUrl', 'URL', { required: true, placeholder: 'https://api.example.com/check?email={email}' }),
        choice('customTestMethod', 'Method', [['GET', 'GET'], ['POST', 'POST']], 'GET'),
        str('customTestFieldPath', 'Result Field Path', { placeholder: 'data.status' }),
        str('customTestValid', 'Good Values', { description: 'Separated by commas' }),
        str('customTestInvalid', 'Bad Values', { description: 'Separated by commas' }),
        str('customTestEmails', 'Test Addresses', { description: 'Up to 20, separated by commas; empty samples your mailboxes and leads' }),
      ],
      request: (ctx, i) => ({
        body: {
          url: param<string>(ctx, i, 'customTestUrl').trim(),
          method: param<string>(ctx, i, 'customTestMethod', 'GET'),
          fieldPath: param<string>(ctx, i, 'customTestFieldPath', '').trim(),
          validValues: values(param(ctx, i, 'customTestValid', '')),
          invalidValues: values(param(ctx, i, 'customTestInvalid', '')),
          testEmails: values(param(ctx, i, 'customTestEmails', '')),
        },
      }),
    },
    { value: 'getPreSendHook', name: 'Get Pre-Send Hook', action: 'Get the pre-send hook', description: 'The URL asked before each send (secret masked)', method: 'GET', path: '/settings/pre-send-hook' },
    {
      value: 'updatePreSendHook',
      name: 'Update Pre-Send Hook',
      action: 'Update the pre-send hook',
      description: 'A URL that allows, holds or denies each send; empty URL turns it off',
      method: 'POST',
      path: '/settings/pre-send-hook',
      fields: [
        str('hookUrl', 'URL', { placeholder: 'https://crm.example.com/mailcrm/pre-send' }),
        coll('hookFields', 'Fields', [
          str('secret', 'Signing Secret', { typeOptions: { password: true }, description: 'Empty keeps the saved one' }),
          bool('clearSecret', 'Remove the Saved Secret', false),
          choice('onError', 'If It Fails', [['allow', 'Send Anyway'], ['hold', 'Hold the Send']], 'allow'),
          choice('scope', 'Ask For', [['first', 'The First Email Only'], ['all', 'Every Email']], 'first'),
          choice('fields', 'Lead Data Sent', [['minimal', 'ID and Email'], ['contact', 'Contact Fields']], 'minimal'),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'hookFields', {}) };
        if (f.secret === '') delete f.secret;
        return { body: { url: param<string>(ctx, i, 'hookUrl', '').trim(), ...f } };
      },
    },
    { value: 'getUniboxSettings', name: 'Get Unibox Settings', action: 'Get the Unibox settings', description: 'How often mail is synced', method: 'GET', path: '/settings/unibox' },
    {
      value: 'updateUniboxSettings',
      name: 'Update Unibox Settings',
      action: 'Update the Unibox settings',
      description: 'Set how often mail is synced',
      method: 'PUT',
      path: '/settings/unibox',
      fields: [num('syncIntervalMinutes', 'Sync Every (Minutes)', 5, { typeOptions: { minValue: 1, maxValue: 60 } })],
      request: (ctx, i) => ({ body: { syncIntervalMinutes: param<number>(ctx, i, 'syncIntervalMinutes', 5) } }),
    },
  ],
};

export const webhook: Resource = {
  value: 'webhook',
  name: 'Webhook',
  operations: [
    { value: 'listEventTypes', name: 'Get Event Types', action: 'Get the webhook events', description: 'Every event a webhook can receive', method: 'GET', path: '/settings/webhooks/events' },
    { value: 'getAll', name: 'Get Many', action: 'Get many webhooks', description: 'Every webhook (secrets masked)', method: 'GET', path: '/settings/webhooks', output: 'list' },
    {
      value: 'create',
      name: 'Create',
      action: 'Create a webhook',
      description: 'Send events to a URL, signed',
      method: 'POST',
      path: '/settings/webhooks',
      fields: [
        str('webhookUrl', 'URL', { required: true, placeholder: 'https://example.com/hooks/mailcrm' }),
        loadedMulti('webhookEvents', 'Events', 'getEvents', { description: 'None chosen: every event' }),
        coll('webhookFields', 'Additional Fields', [
          str('secret', 'Secret', { typeOptions: { password: true }, description: 'Sent as a Bearer token and used to sign each delivery' }),
          bool('active', 'Active', true),
          str('description', 'Description'),
        ]),
      ],
      request: (ctx, i) => ({
        body: {
          url: param<string>(ctx, i, 'webhookUrl').trim(),
          events: idList(param(ctx, i, 'webhookEvents', [])),
          ...param<IDataObject>(ctx, i, 'webhookFields', {}),
        },
      }),
    },
    {
      value: 'update',
      name: 'Update',
      action: 'Update a webhook',
      description: 'Change a webhook, or switch it on or off',
      method: 'PATCH',
      path: '/settings/webhooks/{webhookId}',
      fields: [
        webhookId,
        coll('webhookUpdateFields', 'Update Fields', [
          str('url', 'URL'),
          loadedMulti('events', 'Events', 'getEvents'),
          str('secret', 'Secret', { typeOptions: { password: true } }),
          bool('clearSecret', 'Remove the Secret', false),
          bool('active', 'Active', true),
          str('description', 'Description'),
        ]),
      ],
      request: (ctx, i) => {
        const f = { ...param<IDataObject>(ctx, i, 'webhookUpdateFields', {}) };
        if (f.events !== undefined) f.events = idList(f.events);
        return { body: f };
      },
    },
    { value: 'delete', name: 'Delete', action: 'Delete a webhook', description: 'Delete a webhook', method: 'DELETE', path: '/settings/webhooks/{webhookId}', fields: [webhookId] },
    { value: 'test', name: 'Test', action: 'Send a test delivery', description: 'Send a test payload to the URL', method: 'POST', path: '/settings/webhooks/{webhookId}/test', fields: [webhookId] },
    {
      value: 'simulateEvent',
      name: 'Simulate Event',
      action: 'Send a sample event',
      description: 'Send a sample payload of one event to the URL',
      method: 'POST',
      path: '/settings/webhooks/{webhookId}/test-event',
      fields: [webhookId, loaded('simulateEventType', 'Event', 'getEvents', { required: true })],
      request: (ctx, i) => ({ body: { event: param<string>(ctx, i, 'simulateEventType') } }),
    },
  ],
};

