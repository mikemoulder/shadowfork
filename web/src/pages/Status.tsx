import { useState } from "react";
import { ago, api, short, useApi } from "../api";
import { ErrorBox, Panel, Skeleton, Stat, TxLink } from "../ui";

interface StatusData {
  chain: number;
  uptimeSec: number;
  head: number | null;
  endpoints: { url: string; ok: number; failed: number; lastLatencyMs: number | null; lastError: string | null }[];
  rpc: { started: number; local: Record<string, number>; forwarded: number; errors: number };
  verification: { since: number; running: boolean; matched: number; total: number; runs: { at: number; head: number; matched: number; total: number; frames: number; ms: number; mismatches: { hash: string; first: string }[] }[] };
  evmRules: string;
  feeModel: string;
}

export function Status() {
  const s = useApi<StatusData>("/api/status");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  async function check() {
    setBusy(true); setErr(undefined);
    try { await api("/api/status/verify", { method: "POST", body: "{}" }); s.reload(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  if (s.loading && !s.data) return <Skeleton lines={6} />;
  if (s.error || !s.data) return <ErrorBox error={s.error ?? "no data"} retry={s.reload} />;
  const d = s.data;
  const localCalls = Object.values(d.rpc.local).reduce((a, b) => a + b, 0);
  const healthy = d.endpoints.filter((e) => !e.lastError).length;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Endpoint status</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted">Every hour this server re-executes a few fresh QIE mainnet transactions in its own EVM and diffs every call frame against the QIE node. "Matches the node" is checked continuously, not claimed once.</p>
        </div>
        <button onClick={check} disabled={busy || d.verification.running} className="h-10 rounded-lg bg-signal px-4 text-sm font-medium text-white hover:brightness-110 disabled:opacity-60">{busy || d.verification.running ? "Checking against the node…" : "Run a check now"}</button>
      </div>
      {err && <ErrorBox error={err} />}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        <div className="bg-panel p-4"><Stat label="Agreement with the node" value={d.verification.total ? `${d.verification.matched}/${d.verification.total}` : "first check soon"} sub={`since ${new Date(d.verification.since).toLocaleString()}`} /></div>
        <div className="bg-panel p-4"><Stat label="Head block" value={d.head?.toLocaleString("en-US") ?? "…"} sub={`chain ${d.chain}`} /></div>
        <div className="bg-panel p-4"><Stat label="RPC requests" value={(localCalls + d.rpc.forwarded).toLocaleString("en-US")} sub={`${localCalls} run locally, ${d.rpc.forwarded} forwarded`} /></div>
        <div className="bg-panel p-4"><Stat label="Upstream nodes" value={`${healthy}/${d.endpoints.length} healthy`} sub={`up ${Math.round(d.uptimeSec / 3600 * 10) / 10} h`} /></div>
      </div>
      <Panel title="Verification runs" right="independent re-execution, every frame compared" pad={false}>
        {!d.verification.runs.length ? <p className="p-5 text-sm text-muted">The first run starts 15 seconds after the server starts, then every hour.</p> : (
          <ul className="divide-y divide-line text-sm">
            {d.verification.runs.map((r) => (
              <li key={r.at} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3">
                <span className={`w-20 font-medium ${r.matched === r.total ? "text-ok" : "text-crit"}`}>{r.matched}/{r.total}</span>
                <span className="text-muted">{r.frames} frames · head {r.head.toLocaleString("en-US")} · {(r.ms / 1000).toFixed(1)} s</span>
                <span className="ml-auto text-xs text-faint">{ago(r.at)}</span>
                {r.mismatches.map((m) => <span key={m.hash} className="w-full text-xs text-crit"><TxLink h={m.hash} internal={false} /> {m.first}</span>)}
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Methods served locally">
          <ul className="mono space-y-1 text-[13px]">{Object.entries(d.rpc.local).sort((a, b) => b[1] - a[1]).map(([m, n]) => <li key={m} className="flex justify-between"><span>{m}</span><span className="text-muted">{n}</span></li>)}{!localCalls && <li className="text-muted">none yet</li>}</ul>
        </Panel>
        <Panel title="Upstream QIE nodes">
          <ul className="space-y-1 text-[13px]">{d.endpoints.map((e) => <li key={e.url} className="flex justify-between gap-3"><span className="mono">{short(e.url.replace("https://", ""), 12)}</span><span className={e.lastError ? "text-crit" : "text-muted"}>{e.lastError ? "failing" : `${e.ok} ok${e.lastLatencyMs ? ` · ${e.lastLatencyMs} ms` : ""}`}</span></li>)}</ul>
          <p className="mt-3 text-xs text-faint">Rules: {d.evmRules}. Fees: {d.feeModel}.</p>
        </Panel>
      </div>
    </div>
  );
}
