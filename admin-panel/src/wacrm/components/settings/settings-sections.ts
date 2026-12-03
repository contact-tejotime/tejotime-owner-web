import {
  Coins,
  FileText,
  Inbox,
  LayoutGrid,
  UsersRound,
  Zap,
  type LucideIcon,
} from 'lucide-react';

/**
 * Settings information architecture for the redesigned page.
 *
 * The flat tab strip became a grouped left rail with a new Overview
 * landing. The URL query param stays `?tab=` (deep-linkable, and it
 * keeps the existing links in sidebar.tsx / header.tsx working) — we
 * just map the old values onto the new sections.
 *
 * WACRM (docs/wacrm.md): Your profile, Login & security and Appearance are gone (the person is an
 * admin-panel login), and so are WhatsApp (the connection is the server's environment) and API keys
 * (there is no public API). Their old links land on the nearest section that remains.
 * Fields & tags went too (client, 2026-12-03): WACRM has no tags or custom fields.
 */
export const SETTINGS_SECTIONS = [
  'overview',
  'templates',
  'quick-replies',
  'inbox',
  'deals',
  'members',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const DEFAULT_SECTION: SettingsSection = 'overview';

/** Rail grouping. `adminOnly` items are hidden for non-admins. */
export interface SectionMeta {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  group: 'top' | 'workspace';
}

export const SECTION_META: Record<SettingsSection, SectionMeta> = {
  overview: { id: 'overview', label: 'Overview', icon: LayoutGrid, group: 'top' },
  templates: { id: 'templates', label: 'Templates', icon: FileText, group: 'workspace' },
  'quick-replies': { id: 'quick-replies', label: 'Quick replies', icon: Zap, group: 'workspace' },
  inbox: { id: 'inbox', label: 'Inbox', icon: Inbox, group: 'workspace' },
  deals: { id: 'deals', label: 'Deals & currency', icon: Coins, group: 'workspace' },
  members: { id: 'members', label: 'Team members', icon: UsersRound, group: 'workspace' },
};

export const RAIL_GROUPS: { label: string | null; group: SectionMeta['group'] }[] = [
  { label: null, group: 'top' },
  { label: 'Workspace', group: 'workspace' },
];

function isSection(value: string | null): value is SettingsSection {
  return !!value && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Resolve a raw `?tab=` value to a section. Anything unknown, including the old Fields & tags links
 * (`fields`, `tags`, `custom-fields`), falls back to the Overview landing.
 */
export function resolveSection(raw: string | null): SettingsSection {
  // WACRM: the browser-notifications switch moved from Your profile to Inbox.
  if (raw === 'profile') return 'inbox';
  if (isSection(raw)) return raw;
  return DEFAULT_SECTION;
}
