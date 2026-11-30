import { useState } from "react";
import { encodeFunctionData, maxUint256, parseAbi, parseEther } from "viem";
import { rpc, short } from "../api";
import { Addr, ErrorBox, Panel, Skeleton } from "../ui";
import type { OracleRead } from "./Simulate";

interface Change { account: string; asset: string; symbol?: string; delta: string; formatted?: string }
interface PreviewResult {
  block: number;
  status: "success" | "reverted";
  failure?: { summary: string; reason?: string; hint?: string; origin?: { label?: string; contract: string; function?: string; path: string } };
  sends: Change[];
  receives: Change[];
  approvals: { token: string; symbol?: string; spender: string; spenderName?: string; amount: string; unlimited: boolean }[];
  contracts: { address: string; name?: string; verified: boolean; calls: number }[];
  oracleReads: OracleRead[];
  fee: { gasUsed: number; billedGas: number; recommendedLimit: number; feeQie: string; feeUsd: number | null; priceStale: boolean };
  warnings: { level: "danger" | "caution" | "info"; title: string; detail: string }[];
  summary: string;
}
interface SandwichResult {
  supported: boolean;
  summary: string;
  baselineOut?: string;
  tokenOut?: { symbol?: string; decimals?: number };
  cases: { frontrun: string; victimOut: string; victimSucceeds: boolean; attackerNet: string }[];
  worst?: { victimLossPct: number };
  allowedLossPct?: number;
}

const ME = "0x000000000000000000000000000000000000beef";
const ROUTER = "0x08cd2e72e156d8563b4351eb4065c262a9f553ef";
const WQIE = "0x0087904d95bee9e5f24dc8852804b547981a9139";
const QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
const A = parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])", "function approve(address,uint256) returns (bool)"]);
const swap = (min: bigint, deadline = 2n ** 40n) => encodeFunctionData({ abi: A, functionName: "swapExactETHForTokens", args: [min, [WQIE, QUSDC], ME, deadline] });

const PRESETS = [
  { label: "Swap 100 QIE, no slippage limit", call: { from: ME, to: ROUTER, value: parseEther("100").toString(), data: swap(0n) } },
  { label: "Swap 100 QIE, 1% slippage", call: { from: ME, to: ROUTER, value: parseEther("100").toString(), data: swap(16_550_000n) } },
  { label: "Unlimited QUSDC approval to a plain address", call: { from: ME, to: QUSDC, value: "0", data: encodeFunctionData({ abi: A, functionName: "approve", args: ["0x000000000000000000000000000000000000dEaD", maxUint256] }) } },
  { label: "Swap past its deadline", call: { from: ME, to: ROUTER, value: parseEther("1").toString(), data: swap(0n, 1n) } },
];

const fmt = (v: string, d?: number) => (d === undefined ? v : (Number(v) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: 6 }));

export function Preview() {
  const [form, setForm] = useState<{ from: string; to: string; value: string; data: string }>(PRESETS[0].call);
  const [res, setRes] = useState<PreviewResult | null>(null);
  const [sw, setSw] = useState<SandwichResult | null>(null);
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState<"" | "preview" | "sandwich">("");
  const callObj = () => ({ from: form.from, to: form.to, data: form.data, value: "0x" + BigInt(form.value || "0").toString(16) });
  const overrides = { stateOverrides: { [form.from]: { balance: "0x" + parseEther("1000").toString(16) } } };

  async function run() {
    setBusy("preview"); setErr(undefined); setSw(null);
    try { setRes(await rpc<PreviewResult>("shadowfork_preview", [callObj(), "latest", overrides])); } catch (e) { setErr((e as Error).message); } finally { setBusy(""); }
  }
  async function sandwich() {
    setBusy("sandwich");
    try { setSw(await rpc<SandwichResult>("shadowfork_sandwich", [callObj(), "latest"])); } catch (e) { setErr((e as Error).message); } finally { setBusy(""); }
  }
  const isSwap = form.data.startsWith("0x7ff36ab5");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Transaction preview</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">What a wallet should show before you sign: what leaves your account, what arrives, which allowances you grant, which contracts run, the fee, and anything worth a warning. This is <span className="mono">shadowfork_preview</span> on the RPC endpoint; a wallet can call it with the transaction it is about to sign.</p>
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        {PRESETS.map((p) => <button key={p.label} onClick={() => { setForm(p.call); setRes(null); setSw(null); }} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-signal/40 hover:text-text">{p.label}</button>)}
      </div>
      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-2" title="Transaction to sign">
          <div className="space-y-3">
            {(["from", "to", "value"] as const).map((k) => (
              <label key={k} className="block text-xs text-faint">{k === "value" ? "value (wei)" : k}
                <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} spellCheck={false} className="mono mt-1 h-10 w-full rounded-lg border border-line bg-ink px-3 text-[13px] text-text outline-none focus:border-signal/60" />
              </label>
            ))}
            <label className="block text-xs text-faint">calldata
              <textarea value={form.data} onChange={(e) => setForm({ ...form, data: e.target.value })} rows={4} spellCheck={false} className="mono mt-1 w-full rounded-lg border border-line bg-ink p-3 text-[11px] text-text outline-none focus:border-signal/60" />
            </label>
            <p className="text-xs text-faint">The sender's balance is set to 1,000 QIE for the preview; nothing is sent.</p>
            <button onClick={run} disabled={!!busy} className="h-11 w-full rounded-lg bg-signal text-sm font-medium text-white hover:brightness-110 disabled:opacity-60">{busy === "preview" ? "Simulating on QIE mainnet…" : "Preview the transaction"}</button>
          </div>
        </Panel>

        <div className="space-y-6 lg:col-span-3">
          {busy === "preview" && <Panel><Skeleton lines={6} /></Panel>}
          {err && <ErrorBox error={err} />}
          {res && (
            <section className="enter overflow-hidden rounded-xl border border-line bg-panel">
              <header className={`px-5 py-4 ${res.status === "success" ? "" : "bg-crit/10"}`}>
                <p className="text-[11px] uppercase tracking-wider text-faint">Before you sign · block {res.block.toLocaleString("en-US")}</p>
                <p className={`mt-1 text-lg font-medium ${res.status === "success" ? "" : "text-crit"}`}>{res.status === "success" ? res.summary : "This transaction will fail"}</p>
                {res.failure && <p className="mt-1 text-sm text-muted">{res.failure.summary}</p>}
              </header>
              <div className="grid gap-px bg-line sm:grid-cols-2">
                <div className="bg-panel p-5">
                  <p className="text-[11px] uppercase tracking-wider text-faint">You send</p>
                  {res.sends.length ? res.sends.map((s, i) => <p key={i} className="mono mt-2 text-xl text-crit">−{s.formatted ?? s.delta} <span className="text-base">{s.symbol ?? short(s.asset)}</span></p>) : <p className="mt-2 text-muted">Nothing</p>}
                </div>
                <div className="bg-panel p-5">
                  <p className="text-[11px] uppercase tracking-wider text-faint">You receive</p>
                  {res.receives.length ? res.receives.map((s, i) => <p key={i} className="mono mt-2 text-xl text-ok">+{s.formatted ?? s.delta} <span className="text-base">{s.symbol ?? short(s.asset)}</span></p>) : <p className="mt-2 text-muted">Nothing</p>}
                </div>
              </div>
              {res.approvals.length > 0 && (
                <div className="border-t border-line px-5 py-4">
                  <p className="text-[11px] uppercase tracking-wider text-faint">Allowances you grant</p>
                  {res.approvals.map((a, i) => <p key={i} className="mt-2 text-sm"><span className={a.unlimited ? "font-medium text-high" : ""}>{a.amount} {a.symbol}</span> to <Addr a={a.spender} label={a.spenderName} /></p>)}
                </div>
              )}
              {res.warnings.length > 0 && (
                <ul className="divide-y divide-line border-t border-line">
                  {res.warnings.map((w, i) => (
                    <li key={i} className="flex gap-3 px-5 py-3">
                      <span className={`mt-0.5 h-fit rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${w.level === "danger" ? "bg-crit/15 text-crit" : w.level === "caution" ? "bg-med/15 text-med" : "bg-panel-2 text-muted"}`}>{w.level}</span>
                      <span><span className="text-sm font-medium">{w.title}</span><span className="block text-[13px] text-muted">{w.detail}</span></span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="grid gap-px border-t border-line bg-line sm:grid-cols-2">
                <div className="bg-panel p-5 text-sm">
                  <p className="text-[11px] uppercase tracking-wider text-faint">Fee</p>
                  <p className="mono mt-1">{res.fee.feeQie} QIE{res.fee.feeUsd !== null && <span className="text-muted"> · about ${res.fee.feeUsd.toFixed(5)}</span>}</p>
                  <p className="mt-1 text-xs text-faint">{res.fee.billedGas.toLocaleString("en-US")} gas billed at a {res.fee.recommendedLimit.toLocaleString("en-US")} limit{res.fee.priceStale ? " · QIE/USD price is stale" : ""}</p>
                </div>
                <div className="bg-panel p-5 text-sm">
                  <p className="text-[11px] uppercase tracking-wider text-faint">Contracts that run</p>
                  <ul className="mt-1 space-y-1">{res.contracts.map((c) => <li key={c.address} className="flex items-center gap-2"><Addr a={c.address} label={c.name} />{!c.verified && <span className="text-[11px] text-med">unverified</span>}</li>)}</ul>
                </div>
              </div>
              {isSwap && res.status === "success" && (
                <div className="border-t border-line px-5 py-4">
                  <button onClick={sandwich} disabled={!!busy} className="rounded-lg border border-line px-4 py-2 text-sm font-medium hover:border-signal/50 disabled:opacity-60">{busy === "sandwich" ? "Running attack simulations…" : "Check sandwich exposure"}</button>
                </div>
              )}
            </section>
          )}
          {sw && (
            <Panel className="enter" title="Sandwich exposure" right="front-run, your swap, back-run on one fork per size">
              <p className={`text-sm ${sw.worst && sw.worst.victimLossPct > 1 ? "text-crit" : "text-ok"}`}>{sw.summary}</p>
              {sw.cases.length > 0 && (
                <table className="mt-4 w-full text-left text-[13px]">
                  <thead className="text-[11px] uppercase tracking-wider text-faint"><tr><th className="py-1 font-normal">Attacker buys first</th><th className="py-1 font-normal">You receive</th><th className="py-1 font-normal">Attacker nets</th></tr></thead>
                  <tbody className="divide-y divide-line">
                    {sw.cases.map((c) => (
                      <tr key={c.frontrun}>
                        <td className="mono py-1.5">{fmt(c.frontrun, 18)} QIE</td>
                        <td className={`mono py-1.5 ${c.victimSucceeds ? "" : "text-ok"}`}>{c.victimSucceeds ? `${fmt(c.victimOut, sw.tokenOut?.decimals)} ${sw.tokenOut?.symbol ?? ""}` : "your swap reverts: protected"}</td>
                        <td className="mono py-1.5">{c.victimSucceeds ? `${fmt(c.attackerNet, 18)} QIE` : "none"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
