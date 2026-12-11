"use client";

import { useCallback, useEffect, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McModal from "./McModal";
import { dateTime, useInBrowser } from "./hooks";
import type { KnownIpList } from "./types";

const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/i;

/** An IPv4 or IPv6 address, written out (no zone, no port). The server checks it again. */
export function isIpAddress(raw: string): boolean {
  const s = raw.trim();
  if (V4.test(s)) return true;
  if (!s.includes(":")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h === "" ? [] : h.split(":")));
  let count = 0;
  for (const [i, g] of groups.entries()) {
    if (HEX_GROUP.test(g)) count += 1;
    // An IPv4 tail (::ffff:203.0.113.5) stands for the last two groups.
    else if (i === groups.length - 1 && V4.test(g)) count += 2;
    else return false;
  }
  return halves.length === 2 ? count < 8 : count === 8;
}

/**
 * Settings → General → Known IPs: the addresses whose opens and clicks aren't counted. The list
 * opens in a dialog, read fresh each time (Quickly's "Manage Known IPs").
 */
export default function KnownIpsSection() {
  const k = t.mailcrm.settings.knownIps;
  const [open, setOpen] = useState(false);
  return (
    <section className="section" id="known-ips">
      <h3 className="mc-section-title">{k.title}</h3>
      <p className="hint">{k.intro}</p>
      <button type="button" className="btn-ghost btn-small" onClick={() => setOpen(true)}>
        {k.manage}
      </button>
      {open && <KnownIpsDialog onClose={() => setOpen(false)} />}
    </section>
  );
}

function KnownIpsDialog({ onClose }: { onClose: () => void }) {
  const k = t.mailcrm.settings.knownIps;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const [list, setList] = useState<KnownIpList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ip, setIp] = useState("");
  const [tried, setTried] = useState(false);
  // "add", or the id of the address being removed.
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    () =>
      mcFetch<KnownIpList>("settings/known-ips")
        .then((r) => {
          setList(r);
          setError(null);
        })
        .catch((e) => setError(errorMessage(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const valid = isIpAddress(ip);
  const when = (iso: string | null) => (iso ? (inBrowser ? dateTime(iso) : "…") : "—");

  async function add() {
    setTried(true);
    if (!valid) return;
    const value = ip.trim();
    setBusy("add");
    try {
      await mcFetch("settings/known-ips", { method: "POST", body: { ipAddress: value, permanent: true } });
      toast.ok(format(k.added, { ip: value }));
      setIp("");
      setTried(false);
      await load();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string, address: string) {
    setBusy(id);
    try {
      await mcFetch(`settings/known-ips/${id}`, { method: "DELETE" });
      toast.ok(format(k.removed, { ip: address }));
      await load();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <McModal title={k.title} size="lg" onClose={onClose}>
      <p className="hint">{k.modalIntro}</p>
      <form
        className="mc-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <div className="field mc-ip-field">
          <label htmlFor="mc-known-ip">{k.address}</label>
          <input
            id="mc-known-ip"
            value={ip}
            onChange={(e) => setIp(e.target.value)}
            placeholder={k.placeholder}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={tried && !valid}
            aria-describedby={tried && !valid ? "mc-known-ip-err" : undefined}
          />
        </div>
        <Button type="submit" className="btn-primary btn-small" loading={busy === "add"} disabled={!ip.trim()}>
          {k.add}
        </Button>
      </form>
      {tried && !valid && (
        <p id="mc-known-ip-err" className="mc-err-text">
          {k.invalid}
        </p>
      )}
      {list?.currentIp && <p className="hint">{format(k.current, { ip: list.currentIp })}</p>}

      {error && <div className="alert err">{error}</div>}
      {!list && !error ? (
        <p className="hint">{k.loading}</p>
      ) : list && list.knownIps.length === 0 ? (
        <p className="empty-note">{k.empty}</p>
      ) : list ? (
        <div className="table-wrap">
          <table className="store-table mc-ip-table">
            <thead>
              <tr>
                <th>{k.cols.ip}</th>
                <th>{k.cols.type}</th>
                <th>{k.cols.lastSeen}</th>
                <th>{k.cols.expires}</th>
                <th aria-label={t.mailcrm.leads.cols.actions} />
              </tr>
            </thead>
            <tbody>
              {list.knownIps.map((x) => (
                <tr key={x.id} className={x.isCurrent ? "is-current" : undefined}>
                  <td className="mc-mono">
                    {x.ipAddress}
                    {x.isCurrent && <span className="mc-you"> {k.you}</span>}
                  </td>
                  <td>
                    <span className={`badge ${x.permanent ? "badge-active" : "badge-inactive"}`}>{x.permanent ? k.permanent : k.auto}</span>
                  </td>
                  <td className="mc-nowrap mc-muted">{when(x.lastSeenAt)}</td>
                  <td className="mc-nowrap mc-muted">{when(x.expiresAt)}</td>
                  <td>
                    <Button
                      type="button"
                      className="btn-link mc-danger-link"
                      loading={busy === x.id}
                      aria-label={format(k.removeLabel, { ip: x.ipAddress })}
                      onClick={() => void remove(x.id, x.ipAddress)}
                    >
                      {k.remove}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </McModal>
  );
}
