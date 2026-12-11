"use client";

import { useState } from "react";
import { t } from "@/i18n";
import { Icon } from "@/components/icons";
import { useMcToast } from "./McToast";
import { copyText } from "./hooks";
import type { McpSetup } from "./types";

type Variant = "direct" | "remote";

/**
 * Settings → Integrating → MCP (Quickly's "MCP (AI agents)" card): the endpoint, the five lead
 * tools with the scope each needs, and a config to paste into an MCP client. Quickly offered the
 * mcp-remote bridge only; clients that speak Streamable HTTP themselves get a direct config too.
 */
export default function McpSection({ setup }: { setup: McpSetup }) {
  const m = t.mailcrm.settings.mcp;
  const toast = useMcToast();
  const [variant, setVariant] = useState<Variant>("direct");
  const fragment = JSON.stringify(variant === "direct" ? setup.cursorDirectFragment : setup.cursorMcpFragment, null, 2);

  async function copy(text: string, ok: string) {
    if (await copyText(text)) toast.ok(ok);
    else toast.err(t.mailcrm.common.copyFailed);
  }

  return (
    <section className="section" id="mcp">
      <h3 className="mc-section-title">{m.title}</h3>
      <p className="hint">{m.intro}</p>

      <div className="mc-feature-card">
        <h4 className="mc-subhead">{m.endpoint}</h4>
        <div className="mc-key-row">
          <code className="mc-key-value mc-mono">{setup.mcpHttpUrl}</code>
          <button type="button" className="btn-ghost btn-small" onClick={() => void copy(setup.mcpHttpUrl, t.mailcrm.common.copied)}>
            <Icon name="copy" size={14} /> {m.copyUrl}
          </button>
        </div>
        <p className="hint">{m.endpointHint}</p>
        {setup.mcpHttpUrl.startsWith("http://") && <p className="hint">{m.httpHint}</p>}

        <h4 className="mc-subhead">{m.tools}</h4>
        <div className="table-wrap">
          <table className="store-table mc-mcp-tools">
            <thead>
              <tr>
                <th>{m.cols.tool}</th>
                <th>{m.cols.does}</th>
                <th>{m.cols.needs}</th>
              </tr>
            </thead>
            <tbody>
              {setup.tools.map((tool) => (
                <tr key={tool.name}>
                  <td className="mc-mono mc-nowrap">{tool.name}</td>
                  <td>{tool.description}</td>
                  <td className="mc-mono mc-nowrap">{tool.scope}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h4 className="mc-subhead">{m.config}</h4>
        <div className="chip-row" role="radiogroup" aria-label={m.config}>
          {(["direct", "remote"] as const).map((v) => (
            <label key={v} className="mc-check">
              <input type="radio" name="mc-mcp-variant" checked={variant === v} onChange={() => setVariant(v)} />
              {v === "direct" ? m.direct : m.remote}
            </label>
          ))}
        </div>
        <p className="hint">{variant === "direct" ? m.directHint : m.remoteHint}</p>
        <pre className="mc-pre mc-config-pre">{fragment}</pre>
        <p className="hint">{m.pasteHint}</p>
        <div className="actions">
          <button type="button" className="btn-ghost btn-small" onClick={() => void copy(fragment, m.copiedConfig)}>
            <Icon name="copy" size={14} /> {m.copyConfig}
          </button>
        </div>
      </div>
    </section>
  );
}
