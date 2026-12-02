import { groupInboundMessages } from './activity-grouping'
import type { ActivityItem } from './types'
import { getT } from '@wacrm/lib/i18n/translate'
import { wacrmFetchOrThrow } from '@wacrm/data/client'

const BROADCAST_STATUS_KEYS = new Set(['draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled'])

/** `GET /dashboard/activity`: the raw rows; the wording below is the CRM's. */
interface ActivityRows {
  messages: { id: string; conversation_id: string; created_at: string; contact: { name: string | null; phone: string | null } | null }[]
  contacts: { id: string; name: string | null; phone: string; created_at: string }[]
  deals: { id: string; title: string; updated_at: string; stage: { name: string } | null }[]
  broadcasts: { id: string; name: string; status: string; total_recipients: number; created_at: string }[]
  automation_logs: {
    id: string
    trigger_event: string
    status: string
    created_at: string
    automation: { name: string } | null
    contact: { name: string | null; phone: string } | null
  }[]
}

export async function loadActivity(limit = 20): Promise<ActivityItem[]> {
  const rows = await wacrmFetchOrThrow<ActivityRows>('/dashboard/activity')
  const msgs = { data: rows.messages }
  const contacts = { data: rows.contacts }
  const deals = { data: rows.deals }
  const broadcasts = { data: rows.broadcasts }
  const autoLogs = { data: rows.automation_logs }

  const items: ActivityItem[] = []
  const t = getT('Dashboard.activityFeed.items')

  const grouped = groupInboundMessages(
    msgs.data.map((m) => ({
      id: m.id,
      conversationId: m.conversation_id,
      who: m.contact?.name || m.contact?.phone || t('unknown'),
      at: m.created_at,
    })),
  )

  for (const g of grouped) {
    items.push({
      id: `msg-${g.id}`,
      kind: 'message',
      text: g.count > 1 ? t('newMessages', { who: g.who, count: g.count }) : t('newMessage', { who: g.who }),
      at: g.at,
      href: `/wacrm/inbox?c=${g.conversationId}`,
    })
  }

  for (const c of (contacts.data ?? []) as Array<{ id: string; name: string | null; phone: string; created_at: string }>) {
    items.push({
      id: `contact-${c.id}`,
      kind: 'contact',
      text: t('newContact', { name: c.name || c.phone }),
      at: c.created_at,
      href: '/wacrm/contacts',
    })
  }

  for (const d of (deals.data ?? []) as unknown as Array<{
    id: string
    title: string
    updated_at: string
    stage: { name: string }[] | { name: string } | null
  }>) {
    const stage = Array.isArray(d.stage) ? d.stage[0] : d.stage
    items.push({
      id: `deal-${d.id}`,
      kind: 'deal',
      text: stage?.name
        ? t('dealInStage', { title: d.title, stage: stage.name })
        : t('dealUpdated', { title: d.title }),
      at: d.updated_at,
      href: '/wacrm/pipelines',
    })
  }

  for (const b of (broadcasts.data ?? []) as Array<{
    id: string
    name: string
    status: string
    total_recipients: number
    created_at: string
  }>) {
    const count = String(b.total_recipients)
    const status = BROADCAST_STATUS_KEYS.has(b.status)
      ? t(`broadcastStatusNames.${b.status}`)
      : b.status
    items.push({
      id: `broadcast-${b.id}`,
      kind: 'broadcast',
      text:
        b.status === 'sent'
          ? t('broadcastSent', { name: b.name, count })
          : t('broadcastStatus', { name: b.name, status, count }),
      at: b.created_at,
      href: '/wacrm/broadcasts',
    })
  }

  for (const l of (autoLogs.data ?? []) as unknown as Array<{
    id: string
    trigger_event: string
    status: string
    created_at: string
    automation: { name: string }[] | { name: string } | null
    contact: { name: string | null; phone: string }[] | { name: string | null; phone: string } | null
  }>) {
    const automation = Array.isArray(l.automation) ? l.automation[0] : l.automation
    const contact = Array.isArray(l.contact) ? l.contact[0] : l.contact
    const who = contact?.name || contact?.phone || t('aContact')
    const autoName = automation?.name || t('automationFallback')
    items.push({
      id: `auto-${l.id}`,
      kind: 'automation',
      text: t(l.status === 'failed' ? 'automationFailed' : 'automationTriggered', { name: autoName, who }),
      at: l.created_at,
    })
  }

  return items
    .sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0))
    .slice(0, limit)
}
