import type { IDataObject } from 'n8n-workflow';
import { bool, choice, coll, idList, loaded, loadedMulti, locator, num, param, str, type Resource } from '../spec';

const webhookId = locator('webhookId', 'Webhook', 'searchWebhooks');
const knownIpId = locator('knownIpId', 'Known IP', 'searchKnownIps');
const featureId = loaded('featureId', 'AI Feature', 'getAiFeatures', { default: 'reply_classifier', required: true });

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
    { value: 'getServerInfo', name: 'Get Server Info', action: 'Get the server info', description: 'Version, mode, and the address every tracking link uses', method: 'GET', path: '/settings/server-info' },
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
    // The provider, model and key come from the backend env (AUTOFILL_API_KEY, AUTOFILL_MODEL), so
    // a feature can only be switched on or off and tested here (owner, 2026-12-11).
    {
      value: 'updateAiFeature',
      name: 'Update AI Feature',
      action: 'Switch an AI feature on or off',
      description: 'On or off; switching on tests the connection first. The provider, model and key are set in the backend env.',
      method: 'POST',
      path: '/settings/ai/{featureId}',
      fields: [featureId, bool('aiEnabled', 'Enabled', false)],
      request: (ctx, i) => ({ body: { enabled: param<boolean>(ctx, i, 'aiEnabled', false) } }),
    },
    {
      value: 'verifyAiFeature',
      name: 'Test AI Feature',
      action: 'Test an AI feature',
      description: 'Call the provider with the backend env’s settings',
      method: 'POST',
      path: '/settings/ai/{featureId}/verify',
      fields: [featureId],
      request: () => ({ body: {} }),
    },
    // Mailtester Ninja's key comes from the backend env (MAILCRM_MAILTESTER_API_KEY), so verification
    // can only be switched on or off and tested here; the custom API went (owner, 2026-12-11).
    {
      value: 'getEmailVerification',
      name: 'Get Email Verification',
      action: 'Get the verification settings',
      description: 'Whether address checks are on, and whether the backend env has the Mailtester Ninja key',
      method: 'GET',
      path: '/settings/email-verification',
    },
    {
      value: 'updateEmailVerification',
      name: 'Update Email Verification',
      action: 'Switch email verification on or off',
      description: 'On or off; switching on tests the key first. The Mailtester Ninja key is set in the backend env.',
      method: 'POST',
      path: '/settings/email-verification',
      fields: [bool('verifyEnabled', 'Enabled', false)],
      request: (ctx, i) => ({ body: { enabled: param<boolean>(ctx, i, 'verifyEnabled', false) } }),
    },
    {
      value: 'testEmailVerification',
      name: 'Test Email Verification',
      action: 'Test email verification',
      description: 'Check one address with the backend env’s Mailtester Ninja key',
      method: 'POST',
      path: '/settings/email-verification/test',
      request: () => ({ body: {} }),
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
    { value: 'getUniboxSettings', name: 'Get Inbox Settings', action: 'Get the Inbox settings', description: 'How often mail is synced', method: 'GET', path: '/settings/unibox' },
    {
      value: 'updateUniboxSettings',
      name: 'Update Inbox Settings',
      action: 'Update the Inbox settings',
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

