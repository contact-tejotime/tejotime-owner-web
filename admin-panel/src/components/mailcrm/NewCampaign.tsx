"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { t, format } from "@/i18n";
import CampaignForm from "./CampaignForm";
import { useMcToast } from "./McToast";
import { useInBrowser } from "./hooks";
import { newCampaignDraft } from "./campaign-utils";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";
import type { Mailbox } from "./types";

/** The New campaign page. A new campaign opens on its Sequences tab: writing the emails comes next. */
export default function NewCampaign({ mailboxes }: { mailboxes: Mailbox[] }) {
  // The draft's time zone is the browser's, which the server can't know: render the form only
  // in the browser, so the server's HTML and the first client render agree.
  const inBrowser = useInBrowser();
  return inBrowser ? <NewCampaignForm mailboxes={mailboxes} /> : <CardSkeleton lines={10} />;
}

function NewCampaignForm({ mailboxes }: { mailboxes: Mailbox[] }) {
  const router = useRouter();
  const toast = useMcToast();
  const [initial] = useState(() => ({ ...newCampaignDraft(), mailboxIds: mailboxes.filter((m) => !m.detached && !m.paused).map((m) => m.id) }));
  return (
    <>
      <nav className="mc-crumbs" aria-label={t.mailcrm.campaigns.crumbs}>
        <Link href="/mailcrm/campaigns">{t.mailcrm.tabs.campaigns}</Link> / <span>{t.mailcrm.campaigns.new}</span>
      </nav>
      <CampaignForm
        mode="create"
        initial={initial}
        mailboxes={mailboxes}
        onSaved={(c) => {
          toast.ok(format(t.mailcrm.campaigns.toasts.created, { name: c.name }));
          router.push(`/mailcrm/campaigns/${c.id}?tab=sequences`);
        }}
        onCancel={() => router.push("/mailcrm/campaigns")}
      />
    </>
  );
}
