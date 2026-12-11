"use client";

import { useMemo, useState } from "react";
import { emailDocument } from "./unibox-utils";

const MIN_HEIGHT = 48;
const MAX_HEIGHT = 5000;

/**
 * One email body in a sandboxed iframe (docs/mailcrm.md §Unibox): no script runs in it
 * (`allow-scripts` is never given), links open in a new tab, and it grows to fit its content.
 * `allow-same-origin` only lets this page measure the document; without scripts it grants the
 * email nothing.
 */
export default function EmailFrame({ body, isHtml, title }: { body: string; isHtml: boolean; title: string }) {
  const doc = useMemo(() => emailDocument(body, isHtml), [body, isHtml]);
  const [height, setHeight] = useState(MIN_HEIGHT);

  function fit(frame: HTMLIFrameElement) {
    const d = frame.contentDocument;
    if (!d?.documentElement) return;
    setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, d.documentElement.scrollHeight + 4)));
  }

  return (
    <iframe
      className="mc-email-frame"
      title={title}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      srcDoc={doc}
      style={{ height }}
      onLoad={(e) => {
        const frame = e.currentTarget;
        fit(frame);
        // Opening a folded quote, or a late image, changes the height.
        frame.contentDocument?.querySelectorAll("details").forEach((el) => el.addEventListener("toggle", () => fit(frame)));
        frame.contentDocument?.querySelectorAll("img").forEach((el) => el.addEventListener("load", () => fit(frame)));
      }}
    />
  );
}
