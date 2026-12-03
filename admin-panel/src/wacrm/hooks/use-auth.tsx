"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_CURRENCY } from "@wacrm/lib/currency";
import {
  canEditSettings as canEditSettingsFor,
  canSendMessages as canSendMessagesFor,
  isAccountRole,
  type AccountRole,
} from "@wacrm/lib/auth/roles";
import { wacrmFetch } from "@wacrm/data/client";

/**
 * WACRM's auth context (docs/wacrm.md). The CRM's AuthProvider read a Supabase session and a
 * `profiles` row; here the person is a signed-in TejoTime OWNER admin and everything comes from
 * `GET /admin/wacrm/me`. The context has the CRM's exact shape, so `useCan`, `RequireRole`,
 * `GatedButton` and every `useAuth()` reader work unchanged.
 *
 * Every WACRM user is an owner admin (the backend refuses anyone else), so the role is always
 * `owner` — except that managing members is off: the roster is read-only (owners are made in the
 * panel's Team page), so `canManageMembers` is false and the CRM hides invite / role / remove.
 */

/** The CRM read a Supabase `User`; its screens use only the id and email. */
export interface User {
  id: string;
  email: string | null;
}

interface Profile {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  beta_features: string[];
  account_id: string | null;
  account_role: AccountRole | null;
}

interface AccountSummary {
  id: string;
  name: string;
  default_currency: string;
}

/** What the sender can do, from the server's environment (there is no WhatsApp setup screen). */
export interface SendingState {
  ready: boolean;
  testMode: boolean;
  separateSender: boolean;
  templatesReady: boolean;
  headerUploadsReady: boolean;
  countryCodes: string[];
}

export type AccountStatus = "loading" | "ready" | "unlinked" | "error";

interface MeResponse {
  profile: Profile & { user_id: string };
  account: AccountSummary;
  settings: { default_currency: string; reply_target_minutes: number };
  sending: SendingState;
  serverTime: string;
}

interface AuthContextValue {
  user: User | null;
  profile: Profile | null;
  loading: boolean;
  profileLoading: boolean;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  accountStatus: AccountStatus;
  accountStatusDetail: string | null;
  accountId: string | null;
  accountRole: AccountRole | null;
  account: AccountSummary | null;
  defaultCurrency: string;
  isOwner: boolean;
  isAdmin: boolean;
  isAgent: boolean;
  isViewer: boolean;
  canManageMembers: boolean;
  canEditSettings: boolean;
  canSendMessages: boolean;
  /** WACRM: the sender's state from `/me`; null until it loads. */
  sending: SendingState | null;
  /** WACRM: the auto-reply's wait in Settings → Inbox, in minutes; the dashboard's "late" line too. */
  replyTargetMinutes: number;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const ME_ATTEMPTS = 2;
const ME_RETRY_MS = 1500;

export async function signOutOfPanel() {
  try {
    await fetch("/api/admin-auth/logout", { method: "POST" });
  } catch {
    // The panel's own logout does the same: go to /login whatever happened.
  }
  window.location.href = "/login";
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusDetail, setStatusDetail] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    setStatusDetail(null);
    for (let attempt = 1; ; attempt++) {
      const { data, error } = await wacrmFetch<MeResponse>("/me");
      if (!mounted.current) return;
      if (data) {
        setMe(data);
        break;
      }
      if (attempt < ME_ATTEMPTS && error.status !== 401 && error.status !== 403) {
        await new Promise((r) => setTimeout(r, ME_RETRY_MS));
        continue;
      }
      setStatusDetail(error.message);
      break;
    }
    if (mounted.current) setLoading(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const value = useMemo<AuthContextValue>(() => {
    const role = me && isAccountRole(me.profile.account_role) ? me.profile.account_role : null;
    const profile: Profile | null = me
      ? {
          id: me.profile.id,
          full_name: me.profile.full_name,
          email: me.profile.email,
          avatar_url: me.profile.avatar_url,
          role: me.profile.role,
          beta_features: me.profile.beta_features ?? [],
          account_id: me.profile.account_id,
          account_role: role,
        }
      : null;
    return {
      user: me ? { id: me.profile.user_id, email: me.profile.email || null } : null,
      profile,
      loading,
      profileLoading: loading,
      signOut: signOutOfPanel,
      refreshProfile: load,
      accountStatus: loading ? "loading" : !me ? "error" : role ? "ready" : "unlinked",
      accountStatusDetail: statusDetail,
      accountId: me?.account.id ?? null,
      accountRole: role,
      account: me?.account ?? null,
      defaultCurrency: me?.settings.default_currency ?? DEFAULT_CURRENCY,
      isOwner: role === "owner",
      isAdmin: role === "admin",
      isAgent: role === "agent",
      isViewer: role === "viewer",
      // The roster is read-only here (see the top of this file).
      canManageMembers: false,
      canEditSettings: role ? canEditSettingsFor(role) : false,
      canSendMessages: role ? canSendMessagesFor(role) : false,
      sending: me?.sending ?? null,
      replyTargetMinutes: me?.settings.reply_target_minutes ?? 5,
    };
  }, [me, loading, statusDetail, load]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    return {
      user: null,
      profile: null,
      loading: false,
      profileLoading: false,
      signOut: signOutOfPanel,
      refreshProfile: async () => {},
      account: null,
      defaultCurrency: DEFAULT_CURRENCY,
      accountStatus: "loading",
      accountStatusDetail: null,
      accountId: null,
      accountRole: null,
      isOwner: false,
      isAdmin: false,
      isAgent: false,
      isViewer: false,
      canManageMembers: false,
      canEditSettings: false,
      canSendMessages: false,
      sending: null,
      replyTargetMinutes: 5,
    };
  }
  return ctx;
}
