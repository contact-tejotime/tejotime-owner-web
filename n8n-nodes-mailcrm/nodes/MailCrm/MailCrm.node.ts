import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { listSearch, loadOptions } from './methods';
import { describe, runOperation, type Operation, type Resource } from './spec';
import { campaign, step, variant } from './resources/campaigns';
import { campaignLead, lead } from './resources/leads';
import { emailAccount, mailbox } from './resources/mailboxes';
import { analytics, schedule, status } from './resources/sending';
import { notification, unibox } from './resources/inbox';
import { account, settings, webhook } from './resources/settings';

/**
 * Quickly's n8n node for TejoTime MailCRM: the same resources and operations (in MailCRM's words),
 * against /api/v1/mailcrm-api with an API key. Left out, with the reason: Quickly's bearer-token
 * login (keys only here), creating mailboxes and Gmail / Office 365 OAuth accounts (mailboxes come
 * from MAILCRM_MAILBOXES in the backend's env file, all Zoho Mail).
 */
export const RESOURCES: Resource[] = [
  account,
  analytics,
  campaign,
  campaignLead,
  emailAccount,
  lead,
  mailbox,
  notification,
  schedule,
  settings,
  status,
  step,
  variant,
  unibox,
  webhook,
];

const byKey = new Map<string, Operation>();
for (const r of RESOURCES) for (const o of r.operations) byKey.set(`${r.value}:${o.value}`, o);

export class MailCrm implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'TejoTime MailCRM',
    name: 'mailCrm',
    icon: 'file:mailcrm.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: 'Campaigns, leads, mailboxes, the Unibox and the rest of TejoTime MailCRM',
    defaults: { name: 'MailCRM' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    usableAsTool: true,
    credentials: [{ name: 'mailCrmApi', required: true }],
    properties: describe(RESOURCES),
  };

  methods = { listSearch, loadOptions };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const resource = this.getNodeParameter('resource', i) as string;
        const operation = this.getNodeParameter('operation', i) as string;
        const op = byKey.get(`${resource}:${operation}`);
        if (!op) throw new NodeOperationError(this.getNode(), `Unknown operation "${operation}" for "${resource}"`, { itemIndex: i });
        out.push(...(await runOperation(this, i, op)));
      } catch (error) {
        if (this.continueOnFail()) {
          out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
          continue;
        }
        throw error;
      }
    }
    return [out];
  }
}
