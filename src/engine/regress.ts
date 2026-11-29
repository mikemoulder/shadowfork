// Upgrade regression testing against real QIE mainnet history.
//
// For each historical transaction that touched the contract, execute it twice from the
// identical pre-state: once with the code that is deployed (baseline) and once with the
// candidate code swapped in at the same address. Any difference in status, return data,
// events or storage writes is a behaviour change the upgrade would have caused.
//
// The baseline run is also checked against what actually happened on chain (status + logs),
// so a reported difference is never an artefact of the simulator.

import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { SLOTS } from "../core/abi.ts";
import type { QieRpc, RawTx } from "../core/rpc.ts";
import { Fork, txFromRpc, type ExecutionReport } from "./engine.ts";
import type { AccountOut } from "./tracer.ts";

export type Verdict = "identical" | "gas-only" | "exceeds-original-gas-limit" | "behaviour-changed" | "now-reverts" | "now-succeeds" | "baseline-mismatch" | "error";

export interface RegressionCase {
  hash: string;
  block: number;
  selector: string;
  verdict: Verdict;
  gasBaseline?: number;
  gasCandidate?: number;
  details: string[];
}

export interface RegressionReport {
  target: string;
  codeAt: string; // where the candidate code was installed (the implementation for EIP-1967 proxies)
  candidateBytes: number;
  sampled: number;
  counts: Record<Verdict, number>;
  gas: { baseline: number; candidate: number; deltaPct: number };
  cases: RegressionCase[];
  baselineFidelity: { checked: number; matchedChain: number };
}

const lc = (s?: string) => (s ?? "").toLowerCase();

/** Most recent transactions that touched `address`: top-level calls (explorer txlist) and internal ones (event logs). */
export async function historyFor(rpc: QieRpc, address: string, limit: number, explorer = rpc.config.explorer): Promise<string[]> {
  const hashes: { h: string; b: number }[] = [];
  try {
    const r = await fetch(`${explorer}/api?module=account&action=txlist&address=${address}&sort=desc&page=1&offset=${limit}`, { signal: AbortSignal.timeout(15_000) });
    const j = (await r.json()) as { result?: { hash: string; blockNumber: string; isError: string }[] };
    for (const t of j.result ?? []) hashes.push({ h: t.hash, b: Number(t.blockNumber) });
  } catch {
    /* explorer down: logs alone */
  }
  const head = await rpc.blockNumber();
  for (let to = head, windows = 0; windows < 12 && hashes.length < limit * 2; windows++, to -= rpc.config.maxLogRange) {
    const logs = await rpc.getLogs({ address, fromBlock: Math.max(0, to - rpc.config.maxLogRange + 1), toBlock: to });
    for (const l of logs) hashes.push({ h: l.transactionHash, b: Number(l.blockNumber) });
  }
  const seen = new Set<string>();
  return hashes
    .sort((a, b) => b.b - a.b)
    .map((x) => lc(x.h))
    .filter((h) => (seen.has(h) ? false : (seen.add(h), true)))
    .slice(0, limit);
}

async function runOnce(rpc: QieRpc, raw: RawTx, pre: Record<string, AccountOut>, codeOverride?: { at: string; code: Uint8Array }, gasLimit?: bigint): Promise<ExecutionReport> {
  const n = Number(raw.blockNumber);
  const fork = new Fork(rpc, n - 1);
  fork.state.seed(pre as never);
  if (codeOverride) {
    // Read the account first so the override lands on top of real balance/nonce.
    const A = createAddressFromString(codeOverride.at as `0x${string}`);
    await fork.state.getAccount(A);
    await fork.state.putCode(A, codeOverride.code);
  }
  const block = await fork.header(n);
  let tx = await txFromRpc(raw, fork.common);
  if (gasLimit !== undefined) {
    // Same transaction with a higher gas limit. The signature no longer covers it, so keep the original sender.
    const from = tx.getSenderAddress();
    const bumped = await txFromRpc({ ...raw, gas: "0x" + gasLimit.toString(16) } as RawTx, fork.common);
    tx = Object.assign(Object.create(Object.getPrototypeOf(bumped)), bumped, { getSenderAddress: () => from });
  }
  return fork.run(tx, block, { trace: { tracer: "shadowforkTracer", tracerConfig: { withLog: true } } });
}

function compare(a: ExecutionReport, b: ExecutionReport): { verdict: Verdict; details: string[] } {
  const d: string[] = [];
  if (a.status !== b.status) {
    return {
      verdict: a.status === "success" ? "now-reverts" : "now-succeeds",
      details: [`baseline ${a.status}, candidate ${b.status}${b.revertReason ? ` (${b.revertReason})` : b.error ? ` (${b.error})` : ""}`],
    };
  }
  if (lc(a.returnValue) !== lc(b.returnValue)) d.push(`return data differs: ${a.returnValue.slice(0, 42)} vs ${b.returnValue.slice(0, 42)}`);
  if (a.logs.length !== b.logs.length) d.push(`events: ${a.logs.length} vs ${b.logs.length}`);
  else
    a.logs.forEach((l, i) => {
      const m = b.logs[i];
      if (lc(l.address) !== lc(m.address) || l.topics.join() !== m.topics.join() || lc(l.data) !== lc(m.data)) d.push(`event #${i} differs (${l.topics[0]?.slice(0, 10)})`);
    });
  const post = (r: ExecutionReport) => r.diff?.post ?? {};
  const pa = post(a);
  const pb = post(b);
  for (const acct of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
    const sa = pa[acct]?.storage ?? {};
    const sb = pb[acct]?.storage ?? {};
    for (const slot of new Set([...Object.keys(sa), ...Object.keys(sb)])) {
      if (sa[slot] !== sb[slot]) d.push(`storage ${acct.slice(0, 10)}..[${slot.slice(0, 12)}..] ${sa[slot] ?? "unchanged"} vs ${sb[slot] ?? "unchanged"}`.slice(0, 200));
    }
    const ba = pa[acct]?.balance;
    const bb = pb[acct]?.balance;
    // the sender's balance moves with gas; only flag non-gas differences on other accounts
    if (ba !== bb && acct !== "sender") d.push(`balance of ${acct.slice(0, 10)}.. differs`);
  }
  if (d.length) return { verdict: "behaviour-changed", details: d };
  if (a.gasUsed !== b.gasUsed) return { verdict: "gas-only", details: [`gas ${a.gasUsed} -> ${b.gasUsed} (${b.gasUsed - a.gasUsed > 0 ? "+" : ""}${b.gasUsed - a.gasUsed})`] };
  return { verdict: "identical", details: [] };
}

export async function regress(
  rpc: QieRpc,
  opts: { address: string; candidateRuntime: string; limit?: number; hashes?: string[]; onCase?: (c: RegressionCase) => void },
): Promise<RegressionReport> {
  const target = lc(opts.address);
  // EIP-1967 proxy: the candidate replaces the implementation, not the proxy.
  const implWord = await rpc.getStorageAt(target, SLOTS.implementation).catch(() => "0x0");
  const impl = BigInt(implWord) !== 0n ? "0x" + implWord.slice(-40) : null;
  const codeAt = impl ?? target;
  const code = hexToBytes(opts.candidateRuntime as `0x${string}`);
  const hashes = opts.hashes ?? (await historyFor(rpc, target, opts.limit ?? 50));

  const counts: Record<Verdict, number> = { identical: 0, "gas-only": 0, "exceeds-original-gas-limit": 0, "behaviour-changed": 0, "now-reverts": 0, "now-succeeds": 0, "baseline-mismatch": 0, error: 0 };
  const cases: RegressionCase[] = [];
  let gasA = 0;
  let gasB = 0;
  const fidelity = { checked: 0, matchedChain: 0 };

  for (const h of hashes) {
    let c: RegressionCase;
    try {
      const raw = (await rpc.getTransaction(h))!;
      const [preRaw, receipt] = await Promise.all([rpc.call<Record<string, AccountOut>>("debug_traceTransaction", [h, { tracer: "prestateTracer" }]), rpc.getReceipt(h)]);
      // Correct QIE's sender prestate quirk (see engine.ts replayTransaction).
      const s = preRaw[lc(raw.from)];
      if (s) {
        const feeCap = BigInt((raw as unknown as { maxFeePerGas?: string }).maxFeePerGas ?? raw.gasPrice ?? "0x0");
        s.balance = "0x" + (BigInt(s.balance ?? "0x0") - BigInt(raw.gas) * feeCap).toString(16);
        s.nonce = Number(raw.nonce);
      }
      const a = await runOnce(rpc, raw, structuredClone(preRaw));
      let b = await runOnce(rpc, raw, structuredClone(preRaw), { at: codeAt, code });
      let gasNote: string | null = null;
      if (b.status !== a.status && a.status === "success") {
        // The original limit was probably an exact estimate for the OLD code. Re-run with headroom
        // to separate "costs more gas" from "behaves differently".
        const retry = await runOnce(rpc, raw, structuredClone(preRaw), { at: codeAt, code }, BigInt(raw.gas) * 2n);
        if (retry.status === "success") {
          gasNote = `fails at its original ${Number(raw.gas).toLocaleString("en-US")} gas limit (sized for the old code; the 63/64 call-gas rule makes the margin smaller than it looks); succeeds with more gas, using ${retry.gasUsed.toLocaleString("en-US")}`;
          b = retry;
        }
      }
      fidelity.checked++;
      const chainOk = (a.status === "success") === (receipt!.status === "0x1") && a.logs.length === receipt!.logs.length;
      if (chainOk) fidelity.matchedChain++;
      const cmp = chainOk ? compare(a, b) : { verdict: "baseline-mismatch" as Verdict, details: ["baseline replay does not match the chain; skipped"] };
      // Fee flows move with gas: the sender pays, the block's coinbase receives. Not behaviour.
      const block = (await rpc.getBlock(Number(raw.blockNumber), false)) as unknown as { miner?: string };
      const feeAccounts = [lc(raw.from), lc(block?.miner)].map((x) => `balance of ${x.slice(0, 10)}`);
      cmp.details = cmp.details.filter((x) => !feeAccounts.some((f) => x.startsWith(f)));
      if (cmp.verdict === "behaviour-changed" && cmp.details.length === 0) cmp.verdict = a.gasUsed === b.gasUsed ? "identical" : "gas-only";
      if (gasNote && (cmp.verdict === "gas-only" || cmp.verdict === "identical")) {
        cmp.verdict = "exceeds-original-gas-limit";
        cmp.details = [gasNote];
      }
      gasA += a.gasUsed;
      gasB += b.gasUsed;
      c = { hash: h, block: Number(raw.blockNumber), selector: raw.input.slice(0, 10), verdict: cmp.verdict, gasBaseline: a.gasUsed, gasCandidate: b.gasUsed, details: cmp.details };
    } catch (e) {
      c = { hash: h, block: 0, selector: "", verdict: "error", details: [(e as Error).message.split("\n")[0].slice(0, 160)] };
    }
    counts[c.verdict]++;
    cases.push(c);
    opts.onCase?.(c);
  }
  return {
    target,
    codeAt,
    candidateBytes: code.length,
    sampled: hashes.length,
    counts,
    gas: { baseline: gasA, candidate: gasB, deltaPct: gasA ? ((gasB - gasA) / gasA) * 100 : 0 },
    cases,
    baselineFidelity: fidelity,
  };
}
