"use client";

import type { ReactNode } from "react";
import { t } from "@/i18n";
import Button from "@/components/ui/Button";
import McModal from "./McModal";

/**
 * A yes/no question in a McModal, so it stacks over a form (Escape closes only the question).
 * Every MailCRM confirmation goes through this; Quickly used window.confirm.
 */
export default function McConfirm({
  title,
  body,
  confirmLabel,
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <McModal
      title={title}
      size="sm"
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onCancel} disabled={busy}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className={`${danger ? "btn-danger" : "btn-primary"} btn-small`} loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {typeof body === "string" ? <p>{body}</p> : body}
    </McModal>
  );
}
