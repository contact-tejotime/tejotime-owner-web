// Checks that need no server: the node's description holds together, and every operation of
// Quickly's n8n node is here or left out with a reason. Run with `npm test` (after a build).
import { node, RESOURCES } from './harness.mjs';

let failures = 0;
const fail = (msg) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};

// ---- The description ----
const props = node.description.properties;
const names = new Set(props.map((p) => p.name));
const methods = { loadOptions: new Set(Object.keys(node.methods.loadOptions)), listSearch: new Set(Object.keys(node.methods.listSearch)) };
let ops = 0;
for (const r of RESOURCES) {
  const seen = new Set();
  for (const o of r.operations) {
    ops++;
    if (seen.has(o.value)) fail(`${r.value}: operation ${o.value} twice`);
    seen.add(o.value);
    for (const k of ['name', 'action', 'description', 'method', 'path']) if (!o[k]) fail(`${r.value}.${o.value}: no ${k}`);
    const fields = new Set((o.fields ?? []).map((f) => f.name));
    for (const [, name] of o.path.matchAll(/\{(\w+)\}/g)) if (!fields.has(name)) fail(`${r.value}.${o.value}: path needs {${name}} but has no such field`);
  }
}
function walk(list, where) {
  for (const p of list) {
    const lo = p.typeOptions?.loadOptionsMethod;
    if (lo && !methods.loadOptions.has(lo)) fail(`${where}${p.name}: no loadOptions method ${lo}`);
    for (const dep of p.typeOptions?.loadOptionsDependsOn ?? []) if (!names.has(dep.split('.')[0])) fail(`${where}${p.name}: depends on unknown ${dep}`);
    for (const m of p.modes ?? []) {
      const ls = m.typeOptions?.searchListMethod;
      if (ls && !methods.listSearch.has(ls)) fail(`${where}${p.name}: no listSearch method ${ls}`);
    }
    if (p.options?.length && typeof p.options[0] === 'object' && 'displayName' in p.options[0]) {
      // collection / fixedCollection children
      for (const c of p.options) walk(c.values ?? [c], `${where}${p.name}.`);
    }
    for (const key of Object.keys(p.displayOptions?.show ?? {})) if (!names.has(key)) fail(`${where}${p.name}: shown by unknown field ${key}`);
  }
}
walk(props, '');
// Every operation's fields are reachable: shown for that resource and operation.
for (const r of RESOURCES) {
  for (const o of r.operations) {
    for (const f of o.fields ?? []) {
      const hit = props.some(
        (p) => p.name === f.name && p.displayOptions?.show?.resource?.includes(r.value) && p.displayOptions?.show?.operation?.includes(o.value),
      );
      if (!hit) fail(`${r.value}.${o.value}: field ${f.name} is never shown`);
    }
  }
}
console.log(`Description: ${RESOURCES.length} resources, ${ops} operations, ${props.length} properties`);

// ---- Parity with Quickly's node (14 resources, 111 operations) ----
const ZOHO = 'Excluded: MailCRM sends only through Zoho Mail with app passwords from MAILCRM_MAILBOXES, so there is no Gmail or Office 365 OAuth to check, grant or disconnect';
const AI_ENV = 'Excluded: the AI provider, model and key come from the backend env (AUTOFILL_API_KEY, AUTOFILL_MODEL), so there is no provider or model to pick';
const QUICKLY = {
  account: { getMe: 'account.getApiKey' },
  campaign: Object.fromEntries(
    ['getAll', 'get', 'create', 'update', 'delete', 'duplicate', 'reorder', 'hasLeads', 'getQueue', 'getSent', 'recalculateQueue', 'getAnalyticsSteps', 'previewEmail', 'sendTestEmail'].map((o) => [
      o,
      `campaign.${o}`,
    ]),
  ),
  sequence: { getAll: 'step.getAll', create: 'step.create', update: 'step.update', delete: 'step.delete' },
  sequenceVariant: { getAll: 'variant.getAll', create: 'variant.create', update: 'variant.update', delete: 'variant.delete' },
  lead: Object.fromEntries(
    ['getAll', 'get', 'update', 'delete', 'bulkDelete', 'bulkStatus', 'bulkRecover', 'markReplied', 'recover', 'getHistory', 'getReplies', 'exportCsv'].map((o) => [o, `lead.${o}`]),
  ),
  campaignLead: Object.fromEntries(
    ['add', 'getAll', 'remove', 'updateEnrollment', 'detectProviders', 'verifyEmails', 'verificationStatus', 'exportCsv', 'importCsv'].map((o) => [o, `campaignLead.${o}`]),
  ),
  inbox: {
    getAll: 'mailbox.getAll',
    get: 'mailbox.get',
    create: 'Excluded: mailboxes are created from MAILCRM_MAILBOXES in the backend env file, not through the API',
    update: 'mailbox.update',
    delete: 'mailbox.delete',
    pause: 'mailbox.pause',
    unpause: 'mailbox.unpause',
  },
  schedule: Object.fromEntries(['getSent', 'getScheduled', 'getStats', 'validateQueue', 'recalculateAll', 'recordOpen', 'recordClick'].map((o) => [o, `schedule.${o}`])),
  status: { getStatus: 'status.getStatus', getSystemHealth: 'status.getSystemHealth' },
  settings: {
    ...Object.fromEntries(
      [
        'getSchedulingStrategy',
        'setSchedulingStrategy',
        'getTimeOffset',
        'setTimeOffset',
        'getTestMode',
        'setTestMode',
        'getServerInfo',
        'getMcpSetup',
        'getAiSettings',
        'getAiFeature',
        'updateAiFeature',
        'verifyAiFeature',
        'getEmailVerification',
        'updateEmailVerification',
        'testEmailVerification',
      ].map((o) => [o, `settings.${o}`]),
    ),
    testEmailVerificationCustom:
      'Excluded: email verification uses Mailtester Ninja with the key from the backend env (MAILCRM_MAILTESTER_API_KEY); the owner removed the custom verification API on 2026-12-11',
    listAiProviders: AI_ENV,
    listAiModels: AI_ENV,
    verifyTrackingDomain:
      'Excluded: every tracking link uses the API\'s own address; the owner removed the Beacon relay and the DNS setup (a tracking hostname per mailbox) on 2026-12-11',
    listKnownIPs: 'settings.listKnownIps',
    addKnownIP: 'settings.addKnownIp',
    deleteKnownIP: 'settings.deleteKnownIp',
    heartbeatKnownIP: 'settings.heartbeatKnownIp',
  },
  webhook: Object.fromEntries(['listEventTypes', 'getAll', 'create', 'update', 'delete', 'test'].map((o) => [o, `webhook.${o}`])),
  notification: Object.fromEntries(['list', 'markRead', 'markAllRead', 'delete', 'unreadCount', 'getConfig', 'updateConfig'].map((o) => [o, `notification.${o}`])),
  unibox: Object.fromEntries(['listConversations', 'getSyncStatus', 'getUnreadCount', 'getThread', 'markThreadRead', 'sync', 'loadMore', 'sendEmail'].map((o) => [o, `unibox.${o}`])),
  emailAccount: {
    gmailStatus: ZOHO,
    gmailListAccounts: 'emailAccount.getAll',
    gmailDisconnect: ZOHO,
    gmailPermissions: ZOHO,
    office365Status: ZOHO,
    office365ListAccounts: 'emailAccount.getAll',
    office365Disconnect: ZOHO,
  },
};
const ours = new Set(RESOURCES.flatMap((r) => r.operations.map((o) => `${r.value}.${o.value}`)));
let mapped = 0;
let excluded = 0;
for (const [res, list] of Object.entries(QUICKLY)) {
  for (const [op, target] of Object.entries(list)) {
    if (target.startsWith('Excluded:')) excluded++;
    else if (ours.has(target)) mapped++;
    else fail(`Quickly ${res}.${op} maps to ${target}, which does not exist`);
  }
}
const total = mapped + excluded;
if (total !== 111) fail(`the parity table lists ${total} of Quickly's 111 operations`);
if (Object.keys(QUICKLY).length !== 14) fail(`the parity table lists ${Object.keys(QUICKLY).length} of Quickly's 14 resources`);
const covered = new Set(Object.values(QUICKLY).flatMap(Object.values).filter((t) => ours.has(t)));
console.log(`Parity: ${total} of Quickly's operations — ${mapped} mapped, ${excluded} excluded with a reason; ${ours.size - covered.size} more of our own`);

console.log(failures ? `\n${failures} problem(s)` : '\nAll static checks passed');
process.exit(failures ? 1 : 0);
