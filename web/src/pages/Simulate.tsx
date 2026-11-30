import { useState } from "react";
import { api, short, type Frame } from "../api";
import { Addr, ErrorBox, Panel, Skeleton, Stat } from "../ui";
import { FrameView } from "./TxInspector";

interface SimResult {
  block: number;
  status: string;
  error?: string;
  revertReason?: string;
  returnValue: string;
  gas: { gasUsed: number; requestedLimit: number; chargedAtRequestedLimit: number; recommendedLimit: number; chargedAtRecommended: number; wastedGas: number; note: string };
  assetChanges: { account: string; asset: string; symbol?: string; delta: string; formatted?: string }[];
  tree: Frame | null;
  stateDiff?: { pre: Record<string, { storage?: Record<string, string> }>; post: Record<string, { storage?: Record<string, string>; balance?: string }> };
  profile?: { bySelector: Record<string, number> };
  fork: { accountFetches: number; storageFetches: number; rpcMs: number; execMs: number };
  oracleReads?: OracleRead[];
  failure?: Failure;
}
export interface Failure { summary: string; reason?: string; hint?: string; kind?: string; origin?: { path: string; contract: string; label?: string; function?: string; failOp?: string }; bubbledThrough?: { path: string; contract: string; label?: string; function?: string }[]; caught?: { path: string; label?: string; contract: string; reason?: string }[] }

export function FailurePanel({ f }: { f?: Failure }) {
  if (!f || !f.origin) return null;
  return (
    <Panel title="Why it fails" right="the failing frame, decoded">
      <p className="text-[15px] font-medium text-crit">{f.reason ?? f.kind}</p>
      <p className="mt-1 text-sm">In <span className="mono">{f.origin.label ?? short(f.origin.contract)}.{f.origin.function ?? "fallback"}</span> (frame {f.origin.path}{f.origin.failOp ? `, at ${f.origin.failOp}` : ""}){f.bubbledThrough && f.bubbledThrough.length > 0 && f.origin.path !== "0" ? <>, passed up through <span className="mono">{f.bubbledThrough.map((b) => `${b.label ?? short(b.contract)}.${b.function}`).join(" → ")}</span></> : null}.</p>
      {f.hint && <p className="mt-3 rounded-lg border border-med/30 bg-med/5 p-3 text-sm">{f.hint}</p>}
    </Panel>
  );
}


export interface OracleRead {
  feed: string;
  label?: string;
  caller: string;
  answer: string;
  ageSec: number;
  stale: boolean;
}

export function OracleReads({ reads }: { reads?: OracleRead[] }) {
  if (!reads?.length) return null;
  return (
    <Panel title="Price feeds read during execution" right="age at the moment of the read">
      <ul className="space-y-2 text-sm">
        {reads.map((o, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${o.stale ? "bg-crit/15 text-crit" : "bg-ok/15 text-ok"}`}>{o.stale ? "STALE" : "FRESH"}</span>
            <span className="font-medium">{o.label ?? short(o.feed)}</span>
            <span className="text-muted">{o.ageSec < 3600 ? `${Math.round(o.ageSec / 60)}m` : `${(o.ageSec / 3600).toFixed(1)}h`} old when read by</span>
            <Addr a={o.caller} />
            {o.stale && <span className="text-xs text-crit">the calling contract accepted it</span>}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const PRESETS = [
  {
    label: "Swap 100 QIE for QUSDC on QIEDEX",
    call: { from: "0x000000000000000000000000000000000000beef", to: "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", value: "100000000000000000000", gas: "500000", data: "0x7ff36ab500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000beef000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000087904d95bee9e5f24dc8852804b547981a91390000000000000000000000003f43da82ec9a4f5285f10faf1f26eca7319e5da5" },
    balance: "1000000000000000000000",
  },
  {
    label: "Wrap 5 QIE into WQIE",
    call: { from: "0x000000000000000000000000000000000000beef", to: "0x0087904d95bee9e5f24dc8852804b547981a9139", value: "5000000000000000000", gas: "2500000", data: "0xd0e30db0" },
    balance: "1000000000000000000000",
  },
  {
    label: "QUSDC transfer with no balance (reverts)",
    call: { from: "0x000000000000000000000000000000000000beef", to: "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5", value: "0", gas: "100000", data: "0xa9059cbb000000000000000000000000000000000000000000000000000000000000cafe00000000000000000000000000000000000000000000000000000000000f4240" },
    balance: "1000000000000000000",
  },
];

export function Simulate() {
  const [form, setForm] = useState({ ...PRESETS[0].call, balance: PRESETS[0].balance });
  const [res, setRes] = useState<SimResult | null>(null);
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });

  async function run() {
    setBusy(true);
    setErr(undefined);
    try {
      const { balance, ...call } = form;
      const body = { call: { ...call, value: "0x" + BigInt(call.value || "0").toString(16), gas: "0x" + BigInt(call.gas || "3000000").toString(16) }, balance: balance || undefined };
      setRes(await api<SimResult>("/api/simulate", { method: "POST", body: JSON.stringify(body) }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Simulate an unsigned transaction</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          Runs in Shadowfork's EVM on current QIE mainnet state, fetched lazily from the archive RPC. Nothing is signed or sent. This is <span className="mono">shadowfork_simulate</span> on the RPC endpoint; <span className="mono">debug_traceCall</span> returns the same trace in geth format.
        </p>
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        {PRESETS.map((p) => (
          <button key={p.label} onClick={() => setForm({ ...p.call, balance: p.balance })} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-signal/40 hover:text-text">
            {p.label}
          </button>
        ))}
      </div>
      <Panel>
        <div className="grid gap-3 md:grid-cols-2">
          {(["from", "to", "value", "gas", "balance"] as const).map((k) => (
            <label key={k} className="text-xs text-faint">
              {k === "balance" ? "override sender balance (wei, optional)" : k === "value" ? "value (wei)" : k}
              <input value={(form as Record<string, string>)[k] ?? ""} onChange={set(k)} spellCheck={false} className="mono mt-1 h-10 w-full rounded-lg border border-line bg-ink px-3 text-[13px] text-text outline-none focus:border-signal/60" />
            </label>
          ))}
          <label className="text-xs text-faint md:col-span-2">
            calldata
            <textarea value={form.data} onChange={set("data")} spellCheck={false} rows={3} className="mono mt-1 w-full rounded-lg border border-line bg-ink p-3 text-[12px] text-text outline-none focus:border-signal/60" />
          </label>
        </div>
        <button onClick={run} disabled={busy} className="mt-4 h-11 rounded-lg bg-signal px-6 text-sm font-medium text-white hover:brightness-110 disabled:opacity-60">
          {busy ? "Executing on a fork of QIE mainnet…" : "Simulate"}
        </button>
      </Panel>
      {busy && <Skeleton lines={5} />}
      {err && <ErrorBox error={err} />}
      {res && <SimView r={res} />}
    </div>
  );
}

export function SimView({ r }: { r: SimResult }) {
  const top = Object.entries(r.profile?.bySelector ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return (
    <div className="enter space-y-6">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        <div className="bg-panel p-4"><Stat label="Result" value={<span className={r.status === "success" ? "text-ok" : "text-crit"}>{r.status}</span>} sub={r.revertReason ?? r.error ?? `on block ${r.block.toLocaleString("en-US")}`} /></div>
        <div className="bg-panel p-4"><Stat label="Gas used" value={r.gas.gasUsed.toLocaleString("en-US")} sub={`QIE bills ${r.gas.chargedAtRequestedLimit.toLocaleString("en-US")} at this limit`} /></div>
        <div className="bg-panel p-4"><Stat label="Best gas limit" value={r.gas.recommendedLimit.toLocaleString("en-US")} sub={r.gas.wastedGas > 0 ? <span className="text-med">saves {r.gas.wastedGas.toLocaleString("en-US")} gas</span> : "already optimal"} /></div>
        <div className="bg-panel p-4"><Stat label="Fork cost" value={`${r.fork.execMs} ms`} sub={`${r.fork.accountFetches} accounts, ${r.fork.storageFetches} slots fetched`} /></div>
      </div>
      {r.gas.wastedGas > 0 && <p className="rounded-lg border border-med/30 bg-med/5 p-3 text-sm text-med">{r.gas.note}</p>}
      <FailurePanel f={r.failure} />
      <OracleReads reads={r.oracleReads} />
      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="Call tree" right="local EVM">
          {r.tree ? <FrameView f={r.tree} /> : <p className="text-sm text-muted">No trace.</p>}
        </Panel>
        <div className="space-y-6 lg:col-span-2">
          <Panel title="Asset changes" right="native + ERC-20 + wrapped native">
            {!r.assetChanges.length ? <p className="text-sm text-muted">No balances move.</p> : (
              <ul className="space-y-1.5 text-sm">
                {r.assetChanges.map((a, i) => (
                  <li key={i} className="flex items-center justify-between gap-2">
                    <Addr a={a.account} />
                    <span className={`mono ${a.delta.startsWith("-") ? "text-crit" : "text-ok"}`}>{a.delta.startsWith("-") ? "" : "+"}{a.formatted ?? a.delta} {a.symbol ?? short(a.asset)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {top.length > 0 && (
            <Panel title="Gas profile" right="opcode-level">
              <ul className="mono space-y-1 text-xs">
                {top.map(([k, v]) => {
                  const [addr, sel] = k.split(":");
                  return <li key={k} className="flex justify-between gap-2"><span className="text-muted">{short(addr)}:{sel}</span><span>{v.toLocaleString("en-US")}</span></li>;
                })}
              </ul>
            </Panel>
          )}
          {r.stateDiff && Object.keys(r.stateDiff.post).length > 0 && (
            <Panel title="State diff" right="true diffMode">
              <ul className="mono space-y-2 text-[11px] text-muted">
                {Object.entries(r.stateDiff.post).slice(0, 6).map(([a, p]) => (
                  <li key={a}>
                    <Addr a={a} />
                    {Object.entries(p.storage ?? {}).slice(0, 4).map(([k, v]) => (
                      <div key={k} className="truncate pl-3">{short(k, 5)} {short(r.stateDiff!.pre[a]?.storage?.[k] ?? "0x0", 6)} <span className="text-signal">→</span> {short(v, 6)}</div>
                    ))}
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
