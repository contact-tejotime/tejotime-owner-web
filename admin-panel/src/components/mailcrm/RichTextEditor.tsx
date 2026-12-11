"use client";

import { useEffect, useRef, useState } from "react";
import { t } from "@/i18n";
import McModal from "./McModal";
import { escapeHtml } from "./campaign-utils";

const DROP_TAGS = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "BASE", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT"]);

/**
 * Load HTML into the editor without letting it act: no scripts, frames or forms, no on*
 * handlers, no javascript: links. DOMParser builds the tree without running anything. The stored
 * body is not changed by this; it only decides what the editor shows (and so what it saves).
 */
export function sanitizeForEditor(html: string): string {
  if (typeof DOMParser === "undefined") return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const walk = (el: Element) => {
    for (const child of Array.from(el.children)) {
      if (DROP_TAGS.has(child.tagName)) {
        child.remove();
        continue;
      }
      for (const a of Array.from(child.attributes)) {
        const name = a.name.toLowerCase();
        const v = a.value.trim().toLowerCase();
        if (name.startsWith("on") || ((name === "href" || name === "src") && (v.startsWith("javascript:") || v.startsWith("data:text")))) {
          child.removeAttribute(a.name);
        }
      }
      walk(child);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

type CommandKey = "h1" | "h2" | "h3" | "p" | "b" | "i" | "u" | "s" | "ul" | "ol" | "link" | "quote" | "code" | "clean";

/** The toolbar, in order: the key, its face, and its name in t.mailcrm.editor. */
const COMMANDS: { key: CommandKey; label: string; title: keyof typeof t.mailcrm.editor }[] = [
  { key: "h1", label: "H1", title: "h1" },
  { key: "h2", label: "H2", title: "h2" },
  { key: "h3", label: "H3", title: "h3" },
  { key: "p", label: "¶", title: "paragraph" },
  { key: "b", label: "B", title: "bold" },
  { key: "i", label: "I", title: "italic" },
  { key: "u", label: "U", title: "underline" },
  { key: "s", label: "S", title: "strike" },
  { key: "ul", label: "•", title: "bullets" },
  { key: "ol", label: "1.", title: "numbers" },
  { key: "link", label: "🔗", title: "link" },
  { key: "quote", label: "❝", title: "quote" },
  { key: "code", label: "</>", title: "code" },
  { key: "clean", label: "⌫", title: "clean" },
];

/**
 * The step editor's HTML mode: a contentEditable area and a toolbar (headings, bold, italic,
 * underline, strike, lists, link, quote, code, clear). It is in-house rather than a library, so
 * the panel takes on no new dependency. The browser's editing commands do the work.
 */
export default function RichTextEditor({
  id,
  value,
  onChange,
  placeholder,
  invalid = false,
}: {
  id: string;
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  invalid?: boolean;
}) {
  const r = t.mailcrm.editor;
  const ref = useRef<HTMLDivElement>(null);
  const lastEmitted = useRef<string | null>(null);
  const savedRange = useRef<Range | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("https://");

  // Only a value from outside (a different step, a reset) replaces the content; the editor's own
  // edits come back as the same string, and rewriting them would move the caret.
  useEffect(() => {
    const el = ref.current;
    if (!el || value === lastEmitted.current) return;
    el.innerHTML = sanitizeForEditor(value);
    lastEmitted.current = value;
  }, [value]);

  const emit = () => {
    const html = ref.current?.innerHTML ?? "";
    const clean = html === "<br>" ? "" : html;
    lastEmitted.current = clean;
    onChange(clean);
  };

  const exec = (cmd: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(cmd, false, arg);
    emit();
  };

  const saveSelection = () => {
    const sel = window.getSelection();
    savedRange.current = sel && sel.rangeCount && ref.current?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
  };
  const restoreSelection = () => {
    const sel = window.getSelection();
    if (!sel) return;
    ref.current?.focus();
    if (savedRange.current) {
      sel.removeAllRanges();
      sel.addRange(savedRange.current);
    }
  };

  function run(key: CommandKey) {
    switch (key) {
      case "h1":
      case "h2":
      case "h3":
        return exec("formatBlock", `<${key}>`);
      case "p":
        return exec("formatBlock", "<p>");
      case "b":
        return exec("bold");
      case "i":
        return exec("italic");
      case "u":
        return exec("underline");
      case "s":
        return exec("strikeThrough");
      case "ul":
        return exec("insertUnorderedList");
      case "ol":
        return exec("insertOrderedList");
      case "quote":
        return exec("formatBlock", "<blockquote>");
      case "code": {
        const text = window.getSelection()?.toString() ?? "";
        return exec("insertHTML", `<code>${escapeHtml(text || "code")}</code>`);
      }
      case "clean":
        exec("removeFormat");
        return exec("unlink");
      case "link":
        saveSelection();
        setLinkUrl("https://");
        setLinkOpen(true);
    }
  }

  function insertLink() {
    const url = linkUrl.trim();
    setLinkOpen(false);
    if (!/^(https?:\/\/|mailto:)\S+$/i.test(url)) return;
    restoreSelection();
    const sel = window.getSelection();
    if (sel && sel.toString()) exec("createLink", url);
    else exec("insertHTML", `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
  }

  return (
    <div className={`mc-rte ${invalid ? "invalid" : ""}`}>
      <div className="mc-rte-bar" role="toolbar" aria-label={r.toolbar} aria-controls={id}>
        {COMMANDS.map((c) => (
          <button
            key={c.key}
            type="button"
            className={`mc-rte-btn mc-rte-${c.key}`}
            title={r[c.title]}
            aria-label={r[c.title]}
            // mousedown would move the focus and lose the selection the command acts on.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => run(c.key)}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div
        id={id}
        ref={ref}
        className="mc-rte-area"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-invalid={invalid || undefined}
        data-placeholder={placeholder}
        onInput={emit}
        onBlur={emit}
      />
      {linkOpen && (
        <McModal
          title={r.linkTitle}
          size="sm"
          onClose={() => setLinkOpen(false)}
          footer={
            <>
              <button type="button" className="btn-ghost btn-small" onClick={() => setLinkOpen(false)}>
                {t.mailcrm.common.cancel}
              </button>
              <button type="button" className="btn-primary btn-small" onClick={insertLink}>
                {r.linkInsert}
              </button>
            </>
          }
        >
          <div className="field">
            <label htmlFor={`${id}-link`}>{r.linkUrl}</label>
            <input
              id={`${id}-link`}
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  insertLink();
                }
              }}
              spellCheck={false}
            />
            <div className="hint">{r.linkHint}</div>
          </div>
        </McModal>
      )}
    </div>
  );
}
