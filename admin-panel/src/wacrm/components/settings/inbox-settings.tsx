"use client";

import { useTranslations } from "next-intl";

import { SettingsPanelHead } from "./settings-panel-head";
import { BrowserNotificationsCard } from "./browser-notifications-card";
import { AutoReplyCard } from "./auto-reply-card";

export function InboxSettings() {
  const t = useTranslations("Settings.inbox");

  return (
    <section className="max-w-2xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={t("title")} description={t("description")} />
      {/* WACRM (client 2026-12-03): the "Reply time target" card is gone. Its minutes are now the
          auto-reply's wait, set in the card below; the dashboard still calls a chat late after them. */}
      <AutoReplyCard />
      {/* WACRM: the CRM showed this on "Your profile", which is gone (the admin's profile lives in
          the panel). It is per browser, so it sits with the other inbox preferences. */}
      <BrowserNotificationsCard className="mt-6" />
    </section>
  );
}
