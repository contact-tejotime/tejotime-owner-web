"use client";

import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@wacrm/messages/en.json";

/**
 * WACRM's translations (docs/wacrm.md). The CRM loaded them through the next-intl plugin and
 * `src/i18n/request.ts`; the admin panel has no plugin, so the provider is a client component fed
 * the English catalogue directly. (Rendered from a server component, next-intl's provider would
 * reach for the plugin's request config to fill in formats, time zone and `now`, and throw.)
 *
 * Time zone: the browser's own, so dates read the way the person at the screen expects. The server
 * render uses TejoTime's default zone; WACRM's screens load their data after hydration, so nothing
 * formatted on the server can disagree with the client.
 */
const SERVER_TIME_ZONE = "Asia/Kolkata";

function browserTimeZone(): string {
  if (typeof window === "undefined") return SERVER_TIME_ZONE;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || SERVER_TIME_ZONE;
  } catch {
    return SERVER_TIME_ZONE;
  }
}

export function WacrmIntlProvider({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={messages} timeZone={browserTimeZone()}>
      {children}
    </NextIntlClientProvider>
  );
}
