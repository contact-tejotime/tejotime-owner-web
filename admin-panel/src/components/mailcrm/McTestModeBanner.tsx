"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { t } from "@/i18n";
import { mcFetch } from "./mc-api";
import { useVisibleInterval } from "./hooks";

/** Fired by Settings → Dev when test mode is switched, with the new value as `detail`. */
export const TEST_MODE_EVENT = "mailcrm:test-mode";

/**
 * The banner over every MailCRM page while test mode is on (Quickly's TestModeBanner). Fixes:
 * Quickly's read a field the API never sends (`enabled` instead of the test-mode flag), so it never
 * showed; and it hid itself in production, which is exactly where a forgotten test mode stops
 * every real email. This one reads the flag, shows in every mode, follows the switch in Settings at
 * once, and checks again every five minutes while the tab is visible.
 */
export default function McTestModeBanner() {
  const [on, setOn] = useState(false);
  const read = useCallback(() => {
    void mcFetch<{ testMode: boolean }>("settings/test-mode")
      .then((r) => setOn(r.testMode === true))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    read();
    const onChange = (e: Event) => setOn((e as CustomEvent<boolean>).detail === true);
    window.addEventListener(TEST_MODE_EVENT, onChange);
    return () => window.removeEventListener(TEST_MODE_EVENT, onChange);
  }, [read]);
  useVisibleInterval(read, 5 * 60_000);

  if (!on) return null;
  return (
    <div className="alert warn mc-test-banner" role="status">
      <span>{t.mailcrm.testBanner.text}</span>{" "}
      <Link href="/mailcrm/settings#dev">{t.mailcrm.testBanner.link}</Link>
    </div>
  );
}
