"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";

import { wacrmFetch } from "@wacrm/data/client";
import { useAuth } from "@wacrm/hooks/use-auth";
import { AUTO_REPLY_DELAY_MIN, parseReplyTarget, REPLY_TARGET_MAX, REPLY_TARGET_MIN } from "@wacrm/lib/settings/reply-target";
import { Alert, AlertDescription } from "@wacrm/components/ui/alert";
import { Button } from "@wacrm/components/ui/button";
import { Input } from "@wacrm/components/ui/input";
import { Label } from "@wacrm/components/ui/label";
import { Switch } from "@wacrm/components/ui/switch";
import { Textarea } from "@wacrm/components/ui/textarea";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@wacrm/components/ui/card";

/** The try route's limit (wacrm.routes.ts `/auto-reply/try`). */
const TRY_MAX_LENGTH = 1000;

interface AutoReplySettings {
  auto_reply_enabled: boolean;
  /** Minutes to wait for a person before it goes (0051); 0 = once the store's message has settled. */
  auto_reply_delay_minutes: number;
  /**
   * The gap: the AI doesn't answer a store message within these minutes of its own last reply to that
   * store. Also the dashboard's "late" line, so it is saved even while off.
   */
  reply_target_minutes: number;
  /** Read-only: the server has an AI key (AUTOFILL_API_KEY for Groq, or GEMINI_API_KEY for Google AI). Without one nothing is sent. */
  auto_reply_ai_ready: boolean;
}

/** What `POST /auto-reply/try` answers: what the AI would do with the message. Nothing is sent. */
interface TryResult {
  action: "skip" | "reply" | "rejected";
  kind: string;
  reply: string;
  reason: "empty" | "length" | "link" | "price" | null;
}

/**
 * WACRM (docs/wacrm.md §6a, client 2026-12-15): the AI auto-reply. The AI reads what a store wrote and
 * answers only questions about TejoTime and interest, briefly, in the store's language, with no price
 * and no link. It stays quiet for a store's own WhatsApp Business messages, greetings and anything
 * unclear. The fixed text it replaced is gone from this card (the column stays, unread). The switch,
 * the wait and the gap are saved together, by Save; the server decides when anything is sent.
 */
export function AutoReplyCard({ className }: { className?: string }) {
  // `refreshProfile` re-reads /me, whose settings carry the gap (the dashboard's "late" line) too.
  const { accountId, canEditSettings, profileLoading, refreshProfile } = useAuth();
  const t = useTranslations("Settings.inbox");
  const [saved, setSaved] = useState<Omit<AutoReplySettings, "auto_reply_ai_ready"> | null>(null);
  const [ready, setReady] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [wait, setWait] = useState("");
  const [gap, setGap] = useState("");
  const [saving, setSaving] = useState(false);

  const [tryText, setTryText] = useState("");
  const [trying, setTrying] = useState(false);
  const [tryResult, setTryResult] = useState<TryResult | null>(null);
  const [tryError, setTryError] = useState<string | null>(null);

  function apply(data: AutoReplySettings) {
    const next = {
      auto_reply_enabled: Boolean(data.auto_reply_enabled),
      auto_reply_delay_minutes: data.auto_reply_delay_minutes ?? 0,
      reply_target_minutes: data.reply_target_minutes,
    };
    setSaved(next);
    setReady(data.auto_reply_ai_ready !== false);
    setEnabled(next.auto_reply_enabled);
    setWait(String(next.auto_reply_delay_minutes));
    setGap(String(next.reply_target_minutes));
    return next;
  }

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    wacrmFetch<AutoReplySettings>("/settings").then(({ data, error }) => {
      if (cancelled) return;
      if (error || !data) {
        toast.error(t("loadFailed"));
        return;
      }
      apply(data);
    });
    return () => {
      cancelled = true;
    };
    // `apply` only calls state setters, so it is left out of the dependencies.
  }, [accountId, t]);

  const minutes = parseReplyTarget(wait, AUTO_REPLY_DELAY_MIN);
  const badWait = minutes === null;
  const gapMinutes = parseReplyTarget(gap, REPLY_TARGET_MIN);
  const badGap = gapMinutes === null;
  // The server refuses to switch it on without the AI's key; switching it off always works.
  const cannotSwitchOn = !ready && enabled && saved?.auto_reply_enabled !== true;
  const dirty =
    saved !== null &&
    (enabled !== saved.auto_reply_enabled ||
      minutes !== saved.auto_reply_delay_minutes ||
      gapMinutes !== saved.reply_target_minutes);

  async function handleSave() {
    if (!accountId || !dirty || cannotSwitchOn || minutes === null || gapMinutes === null) return;
    setSaving(true);
    const { data, error } = await wacrmFetch<AutoReplySettings>("/settings", {
      method: "PUT",
      body: {
        auto_reply_enabled: enabled,
        auto_reply_delay_minutes: minutes,
        reply_target_minutes: gapMinutes,
      },
    });
    setSaving(false);
    if (error || !data) {
      toast.error(error?.code === "VALIDATION_ERROR" ? error.message : t("autoReplySaveFailed"));
      return;
    }
    const gapChanged = saved?.reply_target_minutes !== data.reply_target_minutes;
    apply(data);
    toast.success(t("autoReplySaved"));
    if (gapChanged) void refreshProfile();
  }

  async function handleTry() {
    const text = tryText.trim();
    if (!text || trying) return;
    setTrying(true);
    setTryResult(null);
    setTryError(null);
    const { data, error } = await wacrmFetch<TryResult>("/auto-reply/try", { method: "POST", body: { text } });
    setTrying(false);
    if (data) {
      setTryResult(data);
      return;
    }
    if (error?.code === "AI_NOT_CONFIGURED") setReady(false);
    setTryError(
      error?.code === "AI_NOT_CONFIGURED"
        ? t("aiNotReady")
        : error?.code === "AI_BUSY"
          ? t("tryBusy")
          : error?.status === 429
            ? t("tryLimit")
            : t("tryFailed"),
    );
  }

  const disabled = !canEditSettings || profileLoading || saved === null;

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Sparkles className="size-4 text-primary" />
          {t("autoReply")}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t("autoReplyDesc")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!ready && (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertDescription>{t("aiNotReady")}</AlertDescription>
          </Alert>
        )}

        <div className="flex items-center justify-between gap-4">
          <Label htmlFor="auto-reply-switch" className="text-foreground">
            {t("autoReplyToggle")}
          </Label>
          <Switch
            id="auto-reply-switch"
            checked={enabled}
            onCheckedChange={(next) => setEnabled(next)}
            disabled={disabled || (!ready && !enabled)}
            aria-label={t("autoReplyToggle")}
          />
        </div>

        <div className="grid gap-2 sm:max-w-xs">
          <Label htmlFor="auto-reply-wait" className="text-muted-foreground">
            {t("waitLabel")}
          </Label>
          <Input
            id="auto-reply-wait"
            type="number"
            inputMode="numeric"
            min={AUTO_REPLY_DELAY_MIN}
            max={REPLY_TARGET_MAX}
            step={1}
            value={wait}
            onChange={(e) => setWait(e.target.value)}
            disabled={disabled}
            aria-invalid={badWait}
            aria-describedby="auto-reply-wait-hint"
          />
          <p id="auto-reply-wait-hint" className="text-xs text-muted-foreground">
            {badWait ? t("waitInvalid") : t("waitHint")}
          </p>
        </div>

        <div className="grid gap-2 sm:max-w-xs">
          <Label htmlFor="auto-reply-gap" className="text-muted-foreground">
            {t("gapLabel")}
          </Label>
          <Input
            id="auto-reply-gap"
            type="number"
            inputMode="numeric"
            min={REPLY_TARGET_MIN}
            max={REPLY_TARGET_MAX}
            step={1}
            value={gap}
            onChange={(e) => setGap(e.target.value)}
            disabled={disabled}
            aria-invalid={badGap}
            aria-describedby="auto-reply-gap-hint"
          />
          <p id="auto-reply-gap-hint" className="text-xs text-muted-foreground">
            {badGap ? t("gapInvalid") : t("gapHint")}
          </p>
        </div>

        <p className="text-xs text-muted-foreground">
          {canEditSettings ? t("autoReplyRules") : t("autoReplyAdminOnly")}
        </p>

        {canEditSettings && (
          <Button onClick={handleSave} disabled={saving || !dirty || cannotSwitchOn || badWait || badGap}>
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t("saving")}
              </>
            ) : (
              t("save")
            )}
          </Button>
        )}

        <div className="grid gap-2 border-t border-border pt-4">
          <Label htmlFor="auto-reply-try" className="text-foreground">
            {t("tryTitle")}
          </Label>
          <p className="text-xs text-muted-foreground">{t("tryHint")}</p>
          <Textarea
            id="auto-reply-try"
            rows={3}
            maxLength={TRY_MAX_LENGTH}
            value={tryText}
            placeholder={t("tryPlaceholder")}
            onChange={(e) => setTryText(e.target.value)}
            disabled={!ready || trying}
          />
          <div>
            <Button variant="outline" onClick={handleTry} disabled={!ready || trying || tryText.trim() === ""}>
              {trying ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("trying")}
                </>
              ) : (
                t("tryButton")
              )}
            </Button>
          </div>
          <div aria-live="polite">
            {tryError && <p className="text-sm text-destructive">{tryError}</p>}
            {tryResult?.action === "skip" && (
              <p className="text-sm text-foreground">{t("tryQuiet", { kind: tryResult.kind })}</p>
            )}
            {tryResult?.action === "rejected" && (
              <p className="text-sm text-destructive">{t("tryRejected", { reason: tryResult.reason ?? "empty" })}</p>
            )}
            {tryResult?.action === "reply" && (
              <div className="grid gap-1">
                <p className="text-sm text-foreground">{t("tryReply")}</p>
                <p className="whitespace-pre-wrap rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground">
                  {tryResult.reply}
                </p>
              </div>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
