import type { IDataObject, ILoadOptionsFunctions, INodeListSearchItems, INodeListSearchResult, INodePropertyOptions } from 'n8n-workflow';
import { apiRequest } from './transport';

/**
 * The node's pickers. Searches go to the API (Quickly's node fetched everything and filtered it in
 * n8n, so a big list showed only its first rows); a failing list shows nothing rather than failing
 * the editor.
 */

type Row = IDataObject;

/** A field of the node as it is now (for a list that depends on another field), or ''. */
function current(ctx: ILoadOptionsFunctions, name: string): string {
  try {
    const v = ctx.getCurrentNodeParameter(name, { extractValue: true }) as unknown;
    return v === undefined || v === null ? '' : String(v).trim();
  } catch {
    return '';
  }
}

async function rows(ctx: ILoadOptionsFunctions, path: string, qs?: IDataObject, key = 'items'): Promise<Row[]> {
  try {
    const answer = (await apiRequest(ctx, 'GET', path, { qs })) as unknown;
    if (Array.isArray(answer)) return answer as Row[];
    const list = (answer as IDataObject | undefined)?.[key];
    return Array.isArray(list) ? (list as Row[]) : [];
  } catch {
    return [];
  }
}

const has = (filter: string | undefined, ...texts: unknown[]) => {
  const f = (filter ?? '').trim().toLowerCase();
  return !f || texts.some((t) => String(t ?? '').toLowerCase().includes(f));
};

const result = (results: INodeListSearchItems[]): INodeListSearchResult => ({ results: results.slice(0, 200) });

const mailboxName = (m: Row) => (m.displayName ? `${String(m.displayName)} <${String(m.email)}>` : String(m.email));

function stepName(s: Row): string {
  // Positions count from 0; people count steps from 1, as the panel does.
  const n = typeof s.position === 'number' ? `Step ${s.position + 1}` : 'Step';
  if (s.sequenceType === 'personalized') return `${n} — personalized${s.fallbackSubject ? `: ${String(s.fallbackSubject)}` : ''}`;
  return `${n} — ${s.subject ? String(s.subject) : '(reply in thread)'}`;
}

export const listSearch = {
  async searchCampaigns(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/campaigns/options', { search: filter ?? '', limit: 200 });
    return result(list.map((c) => ({ name: String(c.name), value: String(c.id), description: c.paused ? 'Paused' : 'Active' })));
  },

  async searchMailboxes(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/mailboxes');
    return result(list.filter((m) => has(filter, m.email, m.displayName)).map((m) => ({ name: mailboxName(m), value: String(m.id) })));
  },

  async searchLeads(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/leads', { q: filter ?? '', fields: 'lean', limit: 200 });
    return result(list.map((l) => ({ name: String(l.email), value: String(l.id), description: l.name ? String(l.name) : undefined })));
  },

  async searchSteps(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const campaign = current(this, 'campaignId');
    if (!campaign) return { results: [] };
    const list = await rows(this, `/campaigns/${encodeURIComponent(campaign)}/steps`);
    return result(list.filter((s) => has(filter, stepName(s))).map((s) => ({ name: stepName(s), value: String(s.id) })));
  },

  async searchVariants(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const campaign = current(this, 'campaignId');
    const step = current(this, 'stepId');
    if (!campaign || !step) return { results: [] };
    const list = await rows(this, `/campaigns/${encodeURIComponent(campaign)}/steps/${encodeURIComponent(step)}/variants`);
    return result(
      list
        .filter((v) => has(filter, v.label, v.subject))
        .map((v) => ({ name: `${v.label ? String(v.label) : 'Variant'}${v.subject ? ` — ${String(v.subject)}` : ''}`, value: String(v.id), description: v.enabled ? 'On' : 'Off' })),
    );
  },

  async searchCampaignLeads(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const campaign = current(this, 'campaignId');
    if (!campaign) return { results: [] };
    const list = await rows(this, `/campaigns/${encodeURIComponent(campaign)}/leads/page`, { q: filter ?? '', pageSize: 200 });
    return result(list.map((l) => ({ name: String(l.email), value: String(l.leadId), description: [l.name, l.stage].filter(Boolean).join(' · ') || undefined })));
  },

  async searchWebhooks(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/settings/webhooks');
    return result(
      list.filter((w) => has(filter, w.url, w.description)).map((w) => ({ name: String(w.description || w.url), value: String(w.id), description: w.active ? 'Active' : 'Off' })),
    );
  },

  async searchKnownIps(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/settings/known-ips', undefined, 'knownIps');
    return result(
      list.filter((k) => has(filter, k.ipAddress)).map((k) => ({ name: String(k.ipAddress), value: String(k.id), description: k.permanent ? 'Permanent' : 'For 7 days' })),
    );
  },

  async searchThreads(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/unibox', { page: 1, pageSize: 200, leadsOnly: false });
    return result(
      list
        .filter((t) => has(filter, t.subject, t.leadEmail, t.mailboxEmail, t.lastFrom))
        .map((t) => ({
          name: `${t.subject ? String(t.subject).slice(0, 70) : '(no subject)'}`,
          value: String(t.threadId),
          description: String(t.leadEmail || t.lastFrom || t.mailboxEmail || ''),
        })),
    );
  },

  async searchSentEmails(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/schedule/sent', { limit: 200, daysBack: 0, q: filter ?? '' });
    return result(
      list.map((r) => ({ name: `${String(r.leadEmail)} — ${String(r.subject || '(no subject)').slice(0, 50)}`, value: String(r.logId), description: String(r.sentAt ?? '') })),
    );
  },

  async searchNotifications(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
    const list = await rows(this, '/notifications', { limit: 200, q: filter ?? '' });
    return result(list.map((n) => ({ name: String(n.title), value: String(n.id), description: `${n.readAt ? 'Read' : 'Unread'} · ${String(n.createdAt ?? '')}` })));
  },
};

const failed = (what: string): INodePropertyOptions[] => [{ name: `— Could not load ${what} —`, value: '' }];

export const loadOptions = {
  async getMailboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/mailboxes');
    return list.length ? list.map((m) => ({ name: mailboxName(m), value: String(m.id) })) : failed('mailboxes');
  },

  async getMailboxesOrAll(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/mailboxes');
    return [{ name: '— Any —', value: '' }, ...list.map((m) => ({ name: mailboxName(m), value: String(m.id) }))];
  },

  async getCampaigns(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/campaigns/options', { limit: 1000 });
    return [{ name: '— Any —', value: '' }, ...list.map((c) => ({ name: String(c.name), value: String(c.id) }))];
  },

  async getLeads(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/leads', { fields: 'lean', limit: 1000 });
    return list.map((l) => ({ name: l.name ? `${String(l.email)} (${String(l.name)})` : String(l.email), value: String(l.id) }));
  },

  async getCampaignLeads(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const campaign = current(this, 'campaignId');
    if (!campaign) return [{ name: '— Choose a campaign first —', value: '' }];
    const list = await rows(this, `/campaigns/${encodeURIComponent(campaign)}/leads/page`, { pageSize: 500 });
    return list.map((l) => ({ name: String(l.email), value: String(l.leadId) }));
  },

  /** Fix: Quickly's node read the event list as a bare array and so never showed it. */
  async getEvents(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = (await rows(this, '/settings/webhooks/events', undefined, 'events')) as unknown[];
    return list.length ? list.map((e) => ({ name: String(e), value: String(e) })) : failed('events');
  },

  async getAiFeatures(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/settings/ai', undefined, 'features');
    return list.length ? list.map((f) => ({ name: String(f.label ?? f.id), value: String(f.id) })) : [{ name: 'Reply Interest Classifier', value: 'reply_classifier' }];
  },

  async getAiProviders(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
    const list = await rows(this, '/settings/ai/providers', undefined, 'providers');
    return list.length ? list.map((p) => ({ name: String(p.label ?? p.value), value: String(p.value) })) : failed('providers');
  },
};
