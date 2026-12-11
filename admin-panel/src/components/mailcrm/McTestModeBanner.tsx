"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { t } from "@/i18n";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import { useVisibleInterval } from "./hooks";

/**
 * The banner over every MailCRM page while test mode is on (Quickly's TestModeBanner). Fixes:
 * Quickly's read a field the API never sends (`enabled` instead of the test-mode flag), so it never
 * showed; and it hid itself in production, which is exactly where a forgotten test mode stops
 * every real email. This one reads the flag, shows in every mode, and checks again every five
 * minutes while the tab is visible.
 *
 * Settings has had no test-mode switch since the owner removed its Dev tab (2026-12-11): test mode
 * is turned on only through the API (`POST settings/test-mode`), so the banner turns it off. It asks
 * first, because the queued emails then go out to the leads for real.
 */
export default function McTestModeBanner() {
  const b = t.mailcrm.testBanner;
  const toast = useMcToast();
  const router = useRouter();
  const [on, setOn] = useState(false);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const read = useCallback(() => {
    void mcFetch<{ testMode: boolean }>("settings/test-mode")
      .then((r) => setOn(r.testMode === true))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    read();
  }, [read]);
  useVisibleInterval(read, 5 * 60_000);

  async function turnOff() {
    setSaving(true);
    try {
      await mcFetch("settings/test-mode", { method: "POST", body: { testMode: false } });
      setOn(false);
      setAsking(false);
      toast.ok(b.offToast);
      // The page under the banner may show test mode too (Schedule does).
      router.refresh();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  if (!on) return null;
  return (
    <div className="alert warn mc-test-banner" role="status">
      <span>{b.text}</span>{" "}
      <button type="button" className="btn-link" onClick={() => setAsking(true)}>
        {b.turnOff}
      </button>
      {asking && (
        <McConfirm
          title={b.confirmTitle}
          body={b.confirmBody}
          confirmLabel={b.confirm}
          danger
          busy={saving}
          onConfirm={() => void turnOff()}
          onCancel={() => setAsking(false)}
        />
      )}
    </div>
  );
}
