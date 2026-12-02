'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, Loader2, PlugZap } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@wacrm/hooks/use-auth';
import { wacrmFetch } from '@wacrm/data/client';
import type { PhoneHealth } from '@wacrm/lib/whatsapp/phone-health';
import { CURRENCIES } from '@wacrm/lib/currency';
import { Avatar, AvatarFallback, AvatarImage } from '@wacrm/components/ui/avatar';
import { Card } from '@wacrm/components/ui/card';
import { cn } from '@wacrm/lib/utils';

import { SECTION_META, type SettingsSection } from './settings-sections';
import { SettingsChip, StatusDot } from './settings-chip';
import { ROLE_META } from './role-meta';

interface OverviewCounts {
  members: number | null;
  pendingInvites: number | null;
  templates: number | null;
  templatesPending: number | null;
  tags: number | null;
  customFields: number | null;
}

/** WACRM: the sender is the server's environment (`/me`), its number and quality from `/health`. */
interface WhatsAppStatus {
  ready: boolean;
  testMode: boolean;
  separateSender: boolean;
  number: string | null;
}

export function SettingsOverview({
  onSelect,
}: {
  onSelect: (section: SettingsSection) => void;
}) {
  const { user, profile, accountId, accountRole, defaultCurrency, sending } = useAuth();
  const t = useTranslations('Settings.overview');
  const tRoles = useTranslations('Settings.roles');
  const tSections = useTranslations('Settings.sections');

  const [counts, setCounts] = useState<OverviewCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);
  // WhatsApp status is tracked separately: its health check decrypts the
  // token and pings Meta, which is far slower than the cheap count
  // queries. Gating it independently keeps a slow/flaky Meta round-trip
  // from blanking the rest of the landing.
  const [number, setNumber] = useState<string | null>(null);
  const [whatsappLoading, setWhatsappLoading] = useState(true);

  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;

    // Cheap counts — resolve fast, render immediately.
    (async () => {
      setCountsLoading(true);
      const [members, templates, tags, fields] = await Promise.all([
        wacrmFetch<{ members: unknown[] }>('/members'),
        wacrmFetch<{ templates: { status: string }[] }>('/templates'),
        wacrmFetch<unknown[]>('/tags'),
        wacrmFetch<unknown[]>('/custom-fields'),
      ]);
      if (cancelled) return;
      setCounts({
        members: members.data?.members.length ?? null,
        // The roster is read-only: there are no invitations.
        pendingInvites: null,
        templates: templates.data?.templates.length ?? null,
        templatesPending: templates.data
          ? templates.data.templates.filter((tpl) => tpl.status === 'PENDING').length
          : null,
        tags: tags.data?.length ?? null,
        customFields: fields.data?.length ?? null,
      });
      setCountsLoading(false);
    })();

    // The sending number — asks Meta, so slower and independent.
    (async () => {
      setWhatsappLoading(true);
      const { data } = await wacrmFetch<PhoneHealth>('/health');
      if (cancelled) return;
      setNumber(data?.displayPhoneNumber ?? null);
      setWhatsappLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id, accountId]);

  const whatsapp: WhatsAppStatus | null = sending
    ? { ready: sending.ready, testMode: sending.testMode, separateSender: sending.separateSender, number }
    : null;

  const displayName = profile?.full_name || profile?.email || t('yourAccount');
  const initial = (profile?.full_name || profile?.email || 'U').charAt(0).toUpperCase();
  const roleMeta = accountRole ? ROLE_META[accountRole] : null;
  const RoleIcon = roleMeta?.icon;

  const currencyLabel =
    CURRENCIES.find((c) => c.code === defaultCurrency)?.label ?? defaultCurrency;

  // Per-tile loading + subtitle. `null` counts render as a graceful
  // fallback so a single failed query never blanks a tile.
  const tiles: {
    section: SettingsSection;
    loading: boolean;
    subtitle: ReactNode;
  }[] = [
    {
      section: 'members',
      loading: countsLoading,
      subtitle:
        counts?.members == null
          ? t('viewTeamMembers')
          : `${t('membersCount', { count: counts.members })}${
              counts.pendingInvites
                ? ` · ${t('pendingInvites', { count: counts.pendingInvites })}`
                : ''
            }`,
    },
    {
      section: 'templates',
      loading: countsLoading,
      subtitle:
        counts?.templates == null
          ? t('manageTemplates')
          : `${t('templatesCount', { count: counts.templates })}${
              counts.templatesPending
                ? ` · ${t('pendingReview', { count: counts.templatesPending })}`
                : ''
            }`,
    },
    {
      section: 'deals',
      loading: false,
      subtitle: `${defaultCurrency} — ${currencyLabel}`,
    },
    {
      section: 'fields',
      loading: countsLoading,
      subtitle:
        counts?.tags == null && counts?.customFields == null
          ? t('tagsAndFields')
          : `${t('tagsCount', { count: counts?.tags ?? 0 })} · ${t('fieldsCount', {
              count: counts?.customFields ?? 0,
            })}`,
    },
  ];

  return (
    <section className="animate-in fade-in-50 duration-200">
      {/* Identity */}
      <Card className="flex-row items-center gap-4 px-5 py-5">
        <Avatar size="lg" className="size-14">
          {profile?.avatar_url ? (
            <AvatarImage src={profile.avatar_url} alt={displayName} />
          ) : null}
          <AvatarFallback className="bg-primary/10 text-xl text-primary">
            {initial}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold text-foreground">
            {displayName}
          </div>
          {profile?.email ? (
            <div className="truncate text-sm text-muted-foreground">
              {profile.email}
            </div>
          ) : null}
        </div>
        {roleMeta && RoleIcon ? (
          <SettingsChip variant={roleMeta.variant}>
            <RoleIcon />
            {tRoles(accountRole!)}
          </SettingsChip>
        ) : null}
      </Card>

      {/* Status tiles */}
      <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {/* WACRM: WhatsApp is not a section any more (the connection is the server's environment),
            so its tile only reports — there is nothing to open. */}
        <div
          className="flex items-start gap-3.5 rounded-xl border border-border bg-card p-4 text-left"
          title={t('sendingHelp')}
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
            <PlugZap className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-foreground">{t('whatsappSending')}</span>
            <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {!whatsapp ? (
                <>
                  <Loader2 className="size-3 animate-spin" /> {t('loading')}
                </>
              ) : !whatsapp.ready ? (
                <>
                  <StatusDot tone="muted" /> {t('sendingOff')}
                </>
              ) : whatsapp.testMode ? (
                <>
                  <StatusDot tone="muted" /> {t('sendingTestMode')}
                </>
              ) : (
                <>
                  <StatusDot tone="ok" /> {t('sendingReady')}
                </>
              )}
            </span>
            {whatsapp?.ready ? (
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {whatsappLoading
                  ? null
                  : whatsapp.number
                    ? t('sendingFrom', { number: whatsapp.number })
                    : null}
                {!whatsapp.separateSender ? (
                  <span className="block">{t('sendingShared')}</span>
                ) : null}
              </span>
            ) : null}
          </span>
        </div>
        {tiles.map(({ section, loading, subtitle }) => {
          const meta = SECTION_META[section];
          const Icon = meta.icon;
          return (
            <button
              key={section}
              type="button"
              onClick={() => onSelect(section)}
              className={cn(
                'group flex items-start gap-3.5 rounded-xl border border-border bg-card p-4 text-left transition-colors',
                'hover:border-primary-soft-2 hover:bg-card-2',
              )}
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <Icon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-foreground">
                  {tSections(section)}
                </span>
                <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                  {loading ? (
                    <>
                      <Loader2 className="size-3 animate-spin" /> {t('loading')}
                    </>
                  ) : (
                    subtitle
                  )}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
