'use client';

// ============================================================
// MembersTab — Settings → Team members
//
// WACRM (docs/wacrm.md): a READ-ONLY roster of the platform's owner
// admins, the only people who can open WACRM. The CRM's invite links,
// inline role change and remove are gone rather than hidden — a WACRM
// user is always role `owner`, which would pass every `RequireRole`
// gate — because people are added and removed on the admin panel's
// Team page. The live presence summary and per-row dots are kept.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ExternalLink, Loader2 } from 'lucide-react';

import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
} from '@wacrm/components/ui/avatar';
import { Badge } from '@wacrm/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@wacrm/components/ui/tooltip';
import { buttonVariants } from '@wacrm/components/ui/button';
import { Card, CardContent } from '@wacrm/components/ui/card';
import { useTranslations } from 'next-intl';
import { useAuth } from '@wacrm/hooks/use-auth';
import { usePresence } from '@wacrm/hooks/use-presence';
import type { AccountRole } from '@wacrm/lib/auth/roles';
import { presenceLabel, summarize } from '@wacrm/lib/presence';
import {
  PRESENCE_DOT_CLASS,
  PresenceDot,
} from '@wacrm/components/presence/presence-dot';
import { wacrmFetch } from '@wacrm/data/client';
import { ADMIN_TEAM } from '@wacrm/lib/admin-links';
import { SettingsPanelHead } from './settings-panel-head';
import { ROLE_META } from './role-meta';

interface Member {
  user_id: string;
  full_name: string;
  email: string | null;
  avatar_url: string | null;
  role: AccountRole;
  joined_at: string;
  /** The admin's mobile number, shown where the CRM showed an email. */
  mobile?: string | null;
}

function fmtDate(iso: string): string {
  // Match the rest of the dashboard's locale-light formatting.
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function MembersTab() {
  const t = useTranslations('Settings.members');
  const tRoles = useTranslations('Settings.roles');
  const { user } = useAuth();
  const { getPresence, getRow, now } = usePresence();

  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const { data, error } = await wacrmFetch<{ members: Member[] }>('/members');
    if (error || !data) {
      toast.error(error?.message || t('loadFailed'));
    } else {
      setMembers(data.members);
    }
    setLoading(false);
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <section className="animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          // A plain link: the Team page is in the admin panel's own layout (a full page load).
          <a href={ADMIN_TEAM} className={buttonVariants({ variant: 'outline' })}>
            <ExternalLink className="size-4" />
            {t('openTeam')}
          </a>
        }
      />

      <p className="text-xs text-muted-foreground">{t('readOnlyHint')}</p>

      {/* Live presence summary across the roster. Updates without a
          full refresh as heartbeats and the local re-derive tick land. */}
      {members.length > 0 &&
        (() => {
          const counts = summarize(members.map((m) => getPresence(m.user_id)));
          return (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <PresenceDot status="online" />
                {counts.online} {t('online')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <PresenceDot status="away" />
                {counts.away} {t('away')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <PresenceDot status="offline" />
                {counts.offline} {t('offline')}
              </span>
              <span className="text-muted-foreground/70">
                · {t('memberCount', { count: members.length })}
              </span>
            </div>
          );
        })()}

      <Card>
        <CardContent className="p-0">
          <ul className="divide-y divide-border">
            {members.map((member) => {
              const roleMeta = ROLE_META[member.role] ?? ROLE_META.owner;
              const RoleIcon = roleMeta.icon;
              const isSelf = member.user_id === user?.id;
              const presence = getPresence(member.user_id);
              const presenceRow = getRow(member.user_id);
              const presenceText = presenceLabel(
                presence,
                presenceRow?.last_seen_at ?? null,
                now,
              );
              const secondLine = member.email || member.mobile || null;

              return (
                <li
                  key={member.user_id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Avatar className="size-9 shrink-0">
                            {member.avatar_url ? (
                              <AvatarImage
                                src={member.avatar_url}
                                alt={member.full_name || t('memberAlt')}
                              />
                            ) : null}
                            <AvatarFallback className="bg-primary/10 text-sm font-medium text-primary">
                              {(member.full_name || secondLine || 'U')
                                .charAt(0)
                                .toUpperCase()}
                            </AvatarFallback>
                            {/* role+label so screen readers announce
                                presence — the hover tooltip alone isn't
                                reachable by keyboard/AT on a non-focusable
                                avatar. */}
                            <AvatarBadge
                              role="img"
                              aria-label={presenceText}
                              className={PRESENCE_DOT_CLASS[presence]}
                            />
                          </Avatar>
                        }
                      />
                      <TooltipContent>{presenceText}</TooltipContent>
                    </Tooltip>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {member.full_name || t('unnamed')}
                        </span>
                        {isSelf && (
                          <Badge className="bg-muted text-muted-foreground border-border text-[10px] uppercase tracking-wide">
                            {t('you')}
                          </Badge>
                        )}
                      </div>
                      {secondLine && (
                        <p className="truncate text-xs text-muted-foreground">
                          {secondLine}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="hidden sm:block text-right text-xs text-muted-foreground">
                    {t('joined', { date: fmtDate(member.joined_at) })}
                  </div>

                  <span
                    className={`inline-flex w-fit items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium ${roleMeta.className}`}
                  >
                    <RoleIcon className="size-3.5" />
                    {tRoles(member.role)}
                  </span>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </section>
  );
}
