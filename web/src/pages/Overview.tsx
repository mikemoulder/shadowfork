import { useEffect, useState } from "react";
import { ago, dur, short, useApi, useStream, type Alert, type Health, type OracleStatus } from "../api";
import { Addr, ErrorBox, Panel, SEV, Sev, Skeleton, Stat, TxLink } from "../ui";

interface Contracts {
  contracts: { address: string; label: string | null; from_block: number }[];
  stats: { address: string; event: string | null; n: number; last_block: number }[];
}
interface EventRow {
  id: string;
  address: string;
  block: number;
  ts: number;
  tx: string;
  log_index: number;
  event: string | null;
  args: Record<string, string>;
}

export function Overview({ health, runtime }: { health?: Health; runtime?: Health["runtime"] }) {
  const alerts = useApi<{ alerts: Alert[] }>("/api/alerts?limit=50");
  const oracles = useApi<{ sweptAt: number | null; feeds: OracleStatus[] }>("/api/oracles");
  const contracts = useApi<Contracts>("/api/contracts");
  const events = useApi<{ events: EventRow[] }>("/api/events?limit=40");
  const [liveAlerts, setLiveAlerts] = useState<Alert[]>([]);
  const [liveEvents, setLiveEvents] = useState<EventRow[]>([]);
  const [feeds, setFeeds] = useState<OracleStatus[] | null>(null);

  useStream({
    alert: (a: Alert) => setLiveAlerts((x) => [a, ...x].slice(0, 50)),
    event: (e: any) => setLiveEvents((x) => [{ id: `${e.block}:${e.logIndex}`, address: e.address, block: e.block, ts: e.timestamp, tx: e.txHash, log_index: e.logIndex, event: e.event ?? null, args: e.args ?? {} }, ...x].slice(0, 40)),
    oracles: (f: OracleStatus[]) => setFeeds(f),
  });
  useEffect(() => {
    const t = setInterval(() => contracts.reload(), 30_000);
    return () => clearInterval(t);
  }, [contracts.reload]);

  const allAlerts = dedupe([...liveAlerts, ...(alerts.data?.alerts ?? [])]);
  const allEvents = dedupeBy([...liveEvents, ...(events.data?.events ?? [])], (e) => `${e.block}:${e.log_index}`).slice(0, 40);
  const feedList = feeds ?? oracles.data?.feeds ?? [];
  const labels = new Map((contracts.data?.contracts ?? []).map((c) => [c.address, c.label ?? undefined]));
  const bySev = (s: string) => allAlerts.filter((a) => a.severity === s).length;
  const okEndpoints = health?.endpoints.filter((e) => !e.lastError).length ?? 0;
  const serving = health?.endpoints.find((e) => e.ok > 0 && !e.lastError);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Live security monitor</h1>
          <p className="mt-1 max-w-2xl text-sm text-muted">
            Real QIE mainnet events, checked against versioned policies. Each alert names its rule, policy hash and the log or oracle round that triggered it.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-5">
        {[
          <Stat key="h" label="Head block" value={runtime?.head?.toLocaleString("en-US") ?? "…"} sub={runtime?.lagBlocks != null ? (runtime.lagBlocks <= 3 ? "indexer caught up" : `indexer ${runtime.lagBlocks.toLocaleString("en-US")} blocks behind`) : "starting"} />,
          <Stat key="e" label="Events indexed" value={(contracts.data?.stats.reduce((a, s) => a + s.n, 0) ?? 0).toLocaleString("en-US")} sub={`${contracts.data?.contracts.length ?? 0} contracts watched`} />,
          <Stat key="a" label="Open alerts" value={allAlerts.length} sub={<span className="flex gap-2">{(["critical", "high", "medium"] as const).map((s) => <span key={s} className="flex items-center gap-1"><span className={`h-1.5 w-1.5 rounded-full ${SEV[s].dot}`} />{bySev(s)}</span>)}</span>} />,
          <Stat key="o" label="Oracle feeds" value={`${feedList.filter((f) => f.status === "fresh").length}/${feedList.length || 7} fresh`} sub={oracles.data?.sweptAt ? `checked ${ago(oracles.data.sweptAt)}` : "first sweep running"} />,
          <Stat key="r" label="RPC failover" value={`${okEndpoints}/${health?.endpoints.length ?? 5} healthy`} sub={serving ? `serving: ${new URL(serving.url).hostname.split(".")[0]} · ${serving.lastLatencyMs} ms` : "rotates rpc1 to rpc5"} />,
        ].map((s, i) => (
          <div key={i} className="bg-panel p-4">
            {s}
          </div>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="Alerts" right={<span className="flex items-center gap-1.5"><span className="live-dot h-1.5 w-1.5 rounded-full bg-ok" />streaming</span>} pad={false}>
          {alerts.loading && !allAlerts.length ? (
            <div className="p-4"><Skeleton lines={4} /></div>
          ) : alerts.error ? (
            <div className="p-4"><ErrorBox error={alerts.error} retry={alerts.reload} /></div>
          ) : !allAlerts.length ? (
            <p className="p-6 text-sm text-muted">No alerts yet. Rules are evaluated as each block is indexed; oracle freshness is checked every two minutes.</p>
          ) : (
            <ul className="scroll-thin max-h-[520px] divide-y divide-line overflow-y-auto">
              {allAlerts.map((a) => (
                <li key={a.id} className="enter">
                  <a href={`#/alert/${a.id}`} className="flex items-start gap-3 px-4 py-3 hover:bg-panel-2">
                    <Sev s={a.severity} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{a.title}</p>
                      <p className="mt-0.5 truncate text-xs text-muted">{a.detail}</p>
                      <p className="mono mt-1 text-[11px] text-faint">
                        {a.ruleId} · block {a.block.toLocaleString("en-US")} · {a.actions.map((x) => `${x.action}:${x.status}`).join(" ")}
                      </p>
                    </div>
                    <span className="shrink-0 text-[11px] text-faint">{ago(a.createdAt)}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel className="lg:col-span-2" title="QIE Oracle health" right="age vs. observed heartbeat">
          {!feedList.length ? (
            oracles.error ? <ErrorBox error={oracles.error} retry={oracles.reload} /> : <Skeleton lines={7} />
          ) : (
            <ul className="space-y-3">
              {feedList.map((f) => <OracleRow key={f.address} f={f} />)}
            </ul>
          )}
        </Panel>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="Indexed events" right="eth_getLogs, paged in 10k-block windows" pad={false}>
          {events.loading && !allEvents.length ? (
            <div className="p-4"><Skeleton lines={6} /></div>
          ) : !allEvents.length ? (
            <p className="p-6 text-sm text-muted">Backfilling the last ~11 hours of watched contracts…</p>
          ) : (
            <div className="scroll-thin max-h-[420px] overflow-auto">
              <table className="w-full text-left text-[13px]">
                <thead className="sticky top-0 bg-panel text-[11px] uppercase tracking-wider text-faint">
                  <tr><th className="px-4 py-2 font-normal">Event</th><th className="px-2 py-2 font-normal">Contract</th><th className="px-2 py-2 font-normal">Block</th><th className="px-4 py-2 font-normal">Tx</th></tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {allEvents.map((e) => (
                    <tr key={`${e.block}:${e.log_index}`} className="hover:bg-panel-2">
                      <td className="px-4 py-2"><span className="font-medium">{e.event ?? "unknown"}</span> <span className="text-xs text-faint">{eventSummary(e)}</span></td>
                      <td className="px-2 py-2"><Addr a={e.address} label={labels.get(e.address)} /></td>
                      <td className="mono px-2 py-2 text-muted">{e.block.toLocaleString("en-US")}</td>
                      <td className="px-4 py-2"><TxLink h={e.tx} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel className="lg:col-span-2" title="Watched contracts" right={<a href="#/scan" className="hover:text-signal">scan another →</a>}>
          {!contracts.data ? (
            <Skeleton lines={5} />
          ) : (
            <ul className="space-y-2.5">
              {contracts.data.contracts.map((c) => {
                const st = contracts.data!.stats.filter((s) => s.address === c.address);
                const n = st.reduce((a, s) => a + s.n, 0);
                return (
                  <li key={c.address} className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <Addr a={c.address} label={c.label ?? undefined} />
                      <p className="truncate text-[11px] text-faint">{st.map((s) => `${s.event ?? "raw"} ${s.n}`).join(" · ") || "no events yet"}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <span className="mono text-xs text-muted">{n}</span>
                      <a href={`#/scan/${c.address}`} className="rounded border border-line px-2 py-0.5 text-[11px] text-muted hover:border-signal/50 hover:text-signal">scan</a>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

function OracleRow({ f }: { f: OracleStatus }) {
  const hb = f.observedHeartbeatSec;
  const ratio = hb ? Math.min(1, f.ageSec / (hb * 4)) : f.status === "stale" ? 1 : 0.1;
  const color = f.status === "fresh" ? "bg-ok" : f.status === "late" ? "bg-med" : "bg-crit";
  return (
    <li>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="flex items-baseline gap-2">
          <span className="font-medium">{f.symbol}</span>
          <span className="mono text-muted">${f.price < 10 ? f.price.toFixed(4) : f.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>
        </span>
        <span className={`text-xs ${f.status === "fresh" ? "text-ok" : f.status === "late" ? "text-med" : "text-crit"}`}>
          {f.status === "unreadable" ? "unreadable" : `${dur(f.ageSec)} old`}
        </span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-panel-2">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.max(4, ratio * 100)}%` }} />
      </div>
      <p className="mt-1 text-[11px] text-faint">
        {hb ? `usually updates within ${dur(hb)}` : "no update seen in the lookback window"} · {f.updatesObserved} rounds seen · <span className="mono">{short(f.address)}</span>
      </p>
    </li>
  );
}

function eventSummary(e: EventRow) {
  const a = e.args;
  if (e.event === "Transfer") return `${short(a.from)} → ${short(a.to)}`;
  if (e.event === "AnswerUpdated") return `round ${a.roundId}`;
  if (e.event === "Sync") return `reserves updated`;
  if (e.event === "Swap") return `by ${short(a.sender)}`;
  if (e.event === "Approval") return `${short(a.owner)} → ${short(a.spender)}`;
  return "";
}

function dedupe(a: Alert[]) {
  return dedupeBy(a, (x) => x.id);
}
function dedupeBy<T>(a: T[], k: (x: T) => string) {
  const s = new Set<string>();
  return a.filter((x) => (s.has(k(x)) ? false : (s.add(k(x)), true)));
}
