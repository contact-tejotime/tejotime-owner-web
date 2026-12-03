"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2, Zap } from "lucide-react";
import { useTranslations } from "next-intl";

import { wacrmFetch } from "@wacrm/data/client";
import { useAuth } from "@wacrm/hooks/use-auth";
import { Button } from "@wacrm/components/ui/button";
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

/** The API's limit (wacrm.routes.ts settingsSchema, and the 0049 check). */
const MAX_LENGTH = 1024;

interface AutoReplySettings {
  auto_reply_enabled: boolean;
  auto_reply_text: string;
}

/**
 * WACRM (docs/wacrm.md §6a): the fixed text sent back to a store that messages the WACRM number.
 * The switch and the text are saved together, by Save. The server decides when it is sent (once a
 * day per store, not while a person is talking to it, never after a Stop); this card only says so.
 */
export function AutoReplyCard({ className }: { className?: string }) {
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations("Settings.inbox");
  const [saved, setSaved] = useState<AutoReplySettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    wacrmFetch<AutoReplySettings>("/settings").then(({ data, error }) => {
      if (cancelled) return;
      if (error || !data) {
        toast.error(t("loadFailed"));
        return;
      }
      const loaded = {
        auto_reply_enabled: Boolean(data.auto_reply_enabled),
        auto_reply_text: data.auto_reply_text ?? "",
      };
      setSaved(loaded);
      setEnabled(loaded.auto_reply_enabled);
      setText(loaded.auto_reply_text);
    });
    return () => {
      cancelled = true;
    };
  }, [accountId, t]);

  const trimmed = text.trim();
  const needsText = enabled && trimmed === "";
  const dirty =
    saved !== null &&
    (enabled !== saved.auto_reply_enabled || trimmed !== saved.auto_reply_text);

  async function handleSave() {
    if (!accountId || !dirty || needsText) return;
    setSaving(true);
    const { data, error } = await wacrmFetch<AutoReplySettings>("/settings", {
      method: "PUT",
      body: { auto_reply_enabled: enabled, auto_reply_text: trimmed },
    });
    setSaving(false);
    if (error || !data) {
      toast.error(error?.code === "VALIDATION_ERROR" ? error.message : t("autoReplySaveFailed"));
      return;
    }
    const next = { auto_reply_enabled: data.auto_reply_enabled, auto_reply_text: data.auto_reply_text };
    setSaved(next);
    setEnabled(next.auto_reply_enabled);
    setText(next.auto_reply_text);
    toast.success(t("autoReplySaved"));
  }

  const disabled = !canEditSettings || profileLoading || saved === null;

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Zap className="size-4 text-primary" />
          {t("autoReply")}
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t("autoReplyDesc")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <Label htmlFor="auto-reply-switch" className="text-foreground">
            {t("autoReplyToggle")}
          </Label>
          <Switch
            id="auto-reply-switch"
            checked={enabled}
            onCheckedChange={(next) => setEnabled(next)}
            disabled={disabled}
            aria-label={t("autoReplyToggle")}
          />
        </div>

        <div className="grid gap-2">
          <Label htmlFor="auto-reply-text" className="text-muted-foreground">
            {t("autoReplyTextLabel")}
          </Label>
          <Textarea
            id="auto-reply-text"
            rows={4}
            maxLength={MAX_LENGTH}
            value={text}
            placeholder={t("autoReplyPlaceholder")}
            onChange={(e) => setText(e.target.value)}
            disabled={disabled}
            aria-invalid={needsText}
            aria-describedby="auto-reply-hint"
          />
          <div className="flex items-start justify-between gap-4">
            <p id="auto-reply-hint" className="text-xs text-muted-foreground">
              {needsText
                ? t("autoReplyNeedsText")
                : canEditSettings
                  ? t("autoReplyRules")
                  : t("autoReplyAdminOnly")}
            </p>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {t("autoReplyCount", { count: text.length, max: MAX_LENGTH })}
            </span>
          </div>
        </div>

        {canEditSettings && (
          <Button onClick={handleSave} disabled={saving || !dirty || needsText}>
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
      </CardContent>
    </Card>
  );
}
