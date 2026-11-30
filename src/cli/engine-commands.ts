// CLI commands backed by the execution engine.

import { readFileSync, writeFileSync } from "node:fs";
import type { QieRpc, RawTx } from "../core/rpc.ts";
import { formatUnits } from "../core/tokens.ts";
import { buildFrame } from "../core/trace.ts";
import type { Frame } from "../core/types.ts";
import { replayTransaction, traceCall, type CallRequest } from "../engine/engine.ts";
import { regress, type RegressionCase } from "../engine/regress.ts";
import { assetChanges, gasAdvice, oracleReads } from "../engine/simulate.ts";
import { labelFor } from "../core/abi.ts";
import type { CallFrameOut } from "../engine/tracer.ts";
import { diffTraces, sampleTransactions, verifyTx } from "../engine/verify.ts";
import { explainFailure } from "../engine/explain.ts";
import { previewTransaction } from "../engine/preview.ts";
import { sandwichExposure } from "../engine/sandwich.ts";
import { compareLayouts, layoutFromArtifact, layoutFromExplorer } from "../engine/layout.ts";
import { fuzzToken } from "../engine/fuzz.ts";

export const ENGINE_COMMANDS = new Set(["rpc", "simulate", "replay", "regress", "gas-audit", "verify", "preview", "sandwich", "layout", "fuzz"]);

const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (n: number) => (s: string | number) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36);
const out = (v: unknown) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));

type Ctx = { json: boolean; rpc: QieRpc; printTree: (f: Frame) => void };

async function printReport(ctx: Ctx, r: { blockTimestamp: number; status: string; error?: string; revertReason?: string; gasUsed: number; gasLimit: number; callTrace: CallFrameOut | null; logs: { address: string; topics: string[]; data: string }[]; fork: { block: number; accountFetches: number; storageFetches: number; rpcMs: number; execMs: number }; profile?: { byContract: Record<string, number>; bySelector: Record<string, number> } }) {
  console.log(`${r.status === "success" ? green("success") : red("reverted")}${r.revertReason ? red(`: ${r.revertReason}`) : r.error && r.status !== "success" ? red(`: ${r.error}`) : ""}  ${dim(`fork of block ${r.fork.block}, ${r.fork.accountFetches} accounts + ${r.fork.storageFetches} slots fetched lazily, executed in ${r.fork.execMs} ms`)}`);
  if (r.callTrace) {
    console.log(bold("\nCall tree") + dim(" (local EVM, geth callTracer format)"));
    ctx.printTree(await buildFrame(r.callTrace as never, "0", 0));
  }
  const assets = await assetChanges(ctx.rpc, r.callTrace, r.logs);
  if (assets.length) {
    console.log(bold("\nAsset changes"));
    for (const a of assets) {
      const neg = a.delta.startsWith("-");
      console.log(`  ${a.account}  ${(neg ? red : green)((neg ? "" : "+") + (a.formatted ?? a.delta))} ${a.symbol ?? a.asset}`);
    }
  }
  if (r.status !== "success") {
    const why = await explainFailure(r.callTrace);
    console.log(bold("\nWhy it fails"));
    console.log("  " + red(why.summary));
    for (const c of why.caught) console.log(dim(`  caught inside: frame ${c.path} ${c.label ?? c.contract} ${c.reason ?? ""}`));
  }
  const reads = oracleReads(r.callTrace, r.blockTimestamp, labelFor);
  if (reads.length) {
    console.log(bold("\nPrice feeds read during execution"));
    for (const o of reads) {
      const age = o.ageSec < 3600 ? `${Math.round(o.ageSec / 60)}m` : `${(o.ageSec / 3600).toFixed(1)}h`;
      console.log(`  ${(o.stale ? red : green)(o.stale ? "STALE" : "fresh")}  ${o.label ?? o.feed} answer ${o.answer}, ${age} old when read, by ${o.caller}${o.stale ? red("  (the caller did not reject it)") : ""}`);
    }
  }
  const g = gasAdvice(r.gasUsed, r.gasLimit);
  console.log(bold("\nGas on QIE") + dim(" (billed = max(gasUsed, gasLimit / 2))"));
  console.log(`  used ${g.gasUsed.toLocaleString("en-US")}, limit ${g.requestedLimit.toLocaleString("en-US")} -> billed ${g.chargedAtRequestedLimit.toLocaleString("en-US")}`);
  if (g.wastedGas > 0) console.log(yellow(`  set gas to ${g.recommendedLimit.toLocaleString("en-US")}: billed ${g.chargedAtRecommended.toLocaleString("en-US")}, saving ${g.wastedGas.toLocaleString("en-US")} gas`));
  if (r.profile) {
    const top = Object.entries(r.profile.bySelector).sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (top.length) {
      console.log(bold("\nGas profile") + dim(" (opcode-level, by contract:function)"));
      for (const [k, v] of top) console.log(`  ${String(v).padStart(9)}  ${k}`);
    }
  }
}

export async function runEngineCommand(cmd: string, pos: string[], flags: Map<string, string | true>, ctx: Ctx) {
  const rpc = ctx.rpc;
  const f = (k: string) => (typeof flags.get(k) === "string" ? (flags.get(k) as string) : undefined);

  if (cmd === "rpc") {
    process.env.PORT = f("port") ?? process.env.PORT ?? "8545";
    process.env.HOST = f("host") ?? process.env.HOST ?? "127.0.0.1";
    const { createProxy } = await import("../proxy/server.ts");
    const { app } = createProxy(rpc);
    await app.listen({ port: Number(process.env.PORT), host: process.env.HOST });
    console.log(`${bold("Shadowfork RPC for QIE")} on http://${process.env.HOST}:${process.env.PORT}  ${dim(`chain ${rpc.config.chainId}, upstream ${rpc.config.rpcUrls[0]}`)}`);
    console.log(dim("  local: debug_traceCall, eth_simulateV1, eth_call+overrides, debug_traceTransaction(withLog|diffMode), shadowfork_simulate, shadowfork_replay"));
    return new Promise(() => {});
  }

  if (cmd === "simulate") {
    const call: CallRequest = { from: f("from"), to: f("to"), data: f("data") ?? "0x", value: f("value"), gas: f("gas") };
    if (!call.to && call.data === "0x") throw new Error("usage: shadowfork simulate --from 0x.. --to 0x.. --data 0x.. [--value wei] [--gas N] [--block N]");
    const block = f("block") ? Number(f("block")) : await rpc.blockNumber();
    const overrides = f("balance") && call.from ? { [call.from]: { balance: "0x" + BigInt(f("balance")!).toString(16) } } : undefined;
    const r = await traceCall(rpc, call, block, { tracer: "shadowforkTracer", tracerConfig: { withLog: true } }, overrides, { profile: true });
    if (ctx.json) return out({ ...r, assetChanges: await assetChanges(rpc, r.callTrace, r.logs), gas: gasAdvice(r.gasUsed, r.gasLimit) });
    console.log(bold(`\nSimulated on QIE mainnet state at block ${block}`) + dim(" (unsigned; nothing is sent)"));
    await printReport(ctx, r);
    if (r.status !== "success") process.exitCode = 1;
    return;
  }

  if (cmd === "replay") {
    const h = pos[1];
    if (!h) throw new Error("usage: shadowfork replay <hash> [--profile]");
    const r = await replayTransaction(rpc, h, { tracer: "shadowforkTracer", tracerConfig: { withLog: true } }, { profile: true, seedFromNode: !flags.has("independent") });
    const node = await rpc.call<CallFrameOut>("debug_traceTransaction", [h, { tracer: "callTracer" }]).catch(() => null);
    const diffs = node && r.callTrace ? diffTraces(r.callTrace, node) : ["node trace unavailable"];
    if (ctx.json) return out({ ...r, nodeAgreement: { matches: diffs.length === 0, differences: diffs } });
    console.log(bold(`\nReplayed ${h} locally`) + dim(` (block ${r.block})`));
    await printReport(ctx, r);
    console.log(bold("\nAgreement with the QIE node"));
    console.log(diffs.length ? red(`  ${diffs.length} differences: ${diffs.slice(0, 4).join("; ")}`) : green("  every call frame, output and gas figure matches debug_traceTransaction"));
    return;
  }

  if (cmd === "regress") {
    const [address, candidate] = [pos[1], pos[2]];
    if (!address || !candidate) throw new Error("usage: shadowfork regress <address> <artifact.json | 0xRuntimeBytecode> [--limit 50] [--fail]");
    const runtime = candidate.startsWith("0x") ? candidate : (() => {
      const a = JSON.parse(readFileSync(candidate, "utf8"));
      return typeof a.deployedBytecode === "string" ? a.deployedBytecode : a.deployedBytecode.object;
    })();
    const limit = Number(f("limit") ?? 50);
    if (!candidate.startsWith("0x")) {
      const newL = layoutFromArtifact(JSON.parse(readFileSync(candidate, "utf8")));
      if (newL) {
        try {
          const old = await layoutFromExplorer(address);
          const lr = compareLayouts(old.layout, newL);
          if (!ctx.json) {
            console.log(bold("\nStorage layout") + dim(` (deployed verified source, solc ${old.compiler})`));
            console.log(lr.compatible ? green("  compatible") : red(`  INCOMPATIBLE: ${lr.issues.filter((i) => i.severity === "critical").map((i) => i.detail).slice(0, 3).join("; ")}`));
          }
          if (!lr.compatible && flags.has("fail")) process.exitCode = 1;
        } catch (e) {
          if (!ctx.json) console.log(dim(`  storage layout not checked: ${(e as Error).message}`));
        }
      }
    }
    if (!ctx.json) console.log(bold(`\nRegression: ${address}`) + dim(` vs candidate (${(runtime.length - 2) / 2} bytes), last ${limit} transactions that touched it`));
    const sym: Record<string, string> = { identical: green("same    "), "gas-only": cyan("gas     "), "exceeds-original-gas-limit": yellow("gaslimit"), "behaviour-changed": red("CHANGED "), "now-reverts": red("REVERTS "), "now-succeeds": red("SUCCEEDS"), "baseline-mismatch": dim("skipped "), error: dim("error   ") };
    const r = await regress(rpc, {
      address,
      candidateRuntime: runtime,
      limit,
      onCase: ctx.json ? undefined : (x: RegressionCase) => console.log(`  ${sym[x.verdict]} ${x.hash.slice(0, 18)}.. ${dim(x.selector)} ${x.details[0] ? dim(x.details[0].slice(0, 120)) : ""}`),
    });
    if (f("out")) writeFileSync(f("out")!, JSON.stringify(r, null, 2));
    if (ctx.json) out(r);
    else {
      const broken = r.counts["behaviour-changed"] + r.counts["now-reverts"] + r.counts["now-succeeds"];
      console.log(bold("\nSummary"));
      console.log(`  ${r.sampled} transactions replayed twice from identical pre-state; baseline matched the chain in ${r.baselineFidelity.matchedChain}/${r.baselineFidelity.checked}`);
      console.log(`  ${green(r.counts.identical + " identical")}, ${cyan(r.counts["gas-only"] + " gas-only")}, ${yellow(r.counts["exceeds-original-gas-limit"] + " exceed their original gas limit")}, ${(broken ? red : green)(broken + " behaviour changes")}`);
      console.log(`  gas across the sample: ${r.gas.deltaPct >= 0 ? "+" : ""}${r.gas.deltaPct.toFixed(2)}%`);
      if (r.codeAt !== r.target) console.log(dim(`  EIP-1967 proxy: candidate installed at implementation ${r.codeAt}`));
      console.log(broken ? red(bold("\n  UPGRADE CHANGES BEHAVIOUR ON REAL TRANSACTIONS")) : green(bold("\n  No behaviour change on real transactions")));
    }
    const broken = r.counts["behaviour-changed"] + r.counts["now-reverts"] + r.counts["now-succeeds"];
    if (flags.has("fail") && broken) process.exitCode = 1;
    return;
  }

  const callFromFlags = (): CallRequest => ({ from: f("from"), to: f("to"), data: f("data") ?? "0x", value: f("value"), gas: f("gas") });
  const overridesFromFlags = (c: CallRequest) => (f("balance") && c.from ? { [c.from]: { balance: "0x" + BigInt(f("balance")!).toString(16) } } : undefined);

  if (cmd === "preview") {
    const call = callFromFlags();
    if (!call.from || !call.to) throw new Error("usage: shadowfork preview --from 0x.. --to 0x.. --data 0x.. [--value wei] [--gas n] [--balance wei]");
    const p = await previewTransaction(rpc, call, f("block") ? Number(f("block")) : undefined, overridesFromFlags(call));
    if (ctx.json) return out(p);
    console.log(bold("\nBefore you sign") + dim(` (simulated on block ${p.block})`));
    console.log("  " + (p.status === "success" ? p.summary : red(p.summary)));
    for (const x of p.sends) console.log(`  ${red("send")}     ${x.formatted ?? x.delta} ${x.symbol ?? x.asset}`);
    for (const x of p.receives) console.log(`  ${green("receive")}  ${x.formatted ?? x.delta} ${x.symbol ?? x.asset}`);
    for (const a of p.approvals) console.log(`  ${yellow("allow")}    ${a.spenderName ?? a.spender} to spend ${a.amount} ${a.symbol ?? a.token}`);
    console.log(dim(`  contracts: ${p.contracts.map((c) => `${c.name ?? c.address}${c.verified ? "" : " (unverified)"}`).join(", ") || "none"}`));
    console.log(dim(`  fee: ${p.fee.feeQie} QIE${p.fee.feeUsd !== null ? ` (about $${p.fee.feeUsd.toFixed(5)}${p.fee.priceStale ? ", QIE/USD price stale" : ""})` : ""}`));
    for (const w of p.warnings) console.log(`  ${(w.level === "danger" ? red : w.level === "caution" ? yellow : dim)(w.level.toUpperCase().padEnd(7))} ${w.title}: ${dim(w.detail)}`);
    if (p.warnings.some((w) => w.level === "danger")) process.exitCode = 1;
    return;
  }

  if (cmd === "sandwich") {
    const call = callFromFlags();
    const r = await sandwichExposure(rpc, call, f("block") ? Number(f("block")) : undefined);
    if (ctx.json) return out(r);
    console.log(bold("\nSandwich exposure") + dim(" (front-run, your swap, back-run, on one fork per size)"));
    console.log("  " + r.summary);
    for (const c of r.cases) console.log(dim(`  front-run ${formatUnits(BigInt(c.frontrun))} QIE: ${c.victimSucceeds ? `you get ${r.tokenOut?.decimals !== undefined ? formatUnits(BigInt(c.victimOut), r.tokenOut.decimals) : c.victimOut}, attacker nets ${formatUnits(BigInt(c.attackerNet))} QIE` : "your swap reverts (protected)"}`));
    return;
  }

  if (cmd === "layout") {
    const [oldRef, newFile] = [pos[1], pos[2]];
    if (!oldRef || !newFile) throw new Error("usage: shadowfork layout <deployed address | old-artifact.json> <new-artifact.json>");
    const newL = layoutFromArtifact(JSON.parse(readFileSync(newFile, "utf8")));
    if (!newL) throw new Error(`${newFile} has no storageLayout`);
    const old = oldRef.startsWith("0x") ? await layoutFromExplorer(oldRef) : { name: oldRef, layout: layoutFromArtifact(JSON.parse(readFileSync(oldRef, "utf8")))!, compiler: "artifact" };
    const r = compareLayouts(old.layout, newL);
    if (ctx.json) return out({ ...r, old: { name: old.name, compiler: old.compiler } });
    console.log(bold(`\nStorage layout: ${old.name}`) + dim(` (old from ${oldRef.startsWith("0x") ? `verified source, solc ${old.compiler}` : "artifact"})`));
    console.log(r.compatible ? green(`  compatible: ${r.oldVars} variables keep their slots`) : red(bold("  INCOMPATIBLE")));
    for (const i of r.issues) console.log(`  ${(i.severity === "critical" ? red : i.severity === "warning" ? yellow : dim)(i.kind.padEnd(9))} ${i.detail}`);
    if (!r.compatible) process.exitCode = 1;
    return;
  }

  if (cmd === "fuzz") {
    const token = pos[1];
    if (!token) throw new Error("usage: shadowfork fuzz <token address> [candidate-artifact.json] [--sequences 8] [--steps 12] [--seed n]");
    const runtime = pos[2] ? (JSON.parse(readFileSync(pos[2], "utf8")).deployedBytecode as string) : undefined;
    const r = await fuzzToken(rpc, token, { candidateRuntime: runtime, sequences: Number(f("sequences") ?? 8), steps: Number(f("steps") ?? 12), seed: f("seed") ? Number(f("seed")) : undefined });
    if (ctx.json) return out(r);
    console.log(bold(`\nInvariant fuzzing: ${r.symbol ?? token}`) + dim(` (${r.codeUnderTest} code, ${r.sequences} sequences, ${r.stepsRun} steps, seed ${r.seed}, ${r.ms} ms)`));
    for (const [k, v] of Object.entries(r.invariants)) console.log(`  ${v === "held" ? green("held  ") : red("BROKEN")} ${k}`);
    for (const v of r.violations.slice(0, 6)) console.log(red(`  sequence ${v.sequence} step ${v.step}: ${v.op}: ${v.detail}`));
    if (r.violations.length) process.exitCode = 1;
    return;
  }

  if (cmd === "gas-audit") {
    const blocks = Number(f("blocks") ?? 1500);
    const max = Number(f("max") ?? 120);
    const head = await rpc.blockNumber();
    const txs: RawTx[] = [];
    for (let b = head; b > head - blocks && txs.length < max; b--) {
      const blk = (await rpc.getBlock(b, true)) as unknown as { transactions: RawTx[] } | null;
      txs.push(...(blk?.transactions ?? []));
    }
    let billed = 0n, needed = 0n, feeWei = 0n, wasteWei = 0n, floorHits = 0, done = 0;
    const bySender = new Map<string, { txs: number; wasteGas: bigint; wasteWei: bigint }>();
    for (const t of txs.slice(0, max)) {
      try {
        const rec = (await rpc.getReceipt(t.hash))!;
        const r = await replayTransaction(rpc, t.hash, { tracer: "callTracer", tracerConfig: { withLog: false } });
        const used = BigInt(r.gasUsed);
        const bill = BigInt(rec.gasUsed);
        const price = BigInt(rec.effectiveGasPrice ?? t.gasPrice ?? "0x0");
        billed += bill;
        needed += used;
        feeWei += bill * price;
        const waste = bill > used ? bill - used : 0n;
        wasteWei += waste * price;
        if (waste > 0n) floorHits++;
        const s = bySender.get(t.from) ?? { txs: 0, wasteGas: 0n, wasteWei: 0n };
        s.txs++;
        s.wasteGas += waste;
        s.wasteWei += waste * price;
        bySender.set(t.from, s);
        done++;
        if (!ctx.json && done % 10 === 0) process.stderr.write(dim(`  replayed ${done}/${Math.min(max, txs.length)}\r`));
      } catch {
        /* skip */
      }
    }
    const top = [...bySender.entries()].sort((a, b) => (b[1].wasteWei > a[1].wasteWei ? 1 : -1)).slice(0, 5);
    const res = { blocks: [head - blocks + 1, head], txs: done, floorHits, billedGas: billed.toString(), neededGas: needed.toString(), wastedPct: billed ? Number(((billed - needed) * 10000n) / billed) / 100 : 0, feeWei: feeWei.toString(), wasteWei: wasteWei.toString(), topSenders: top.map(([a, s]) => ({ sender: a, txs: s.txs, wastedGas: s.wasteGas.toString(), wastedWei: s.wasteWei.toString() })) };
    if (ctx.json) return out(res);
    console.log(bold(`\nQIE gas audit`) + dim(`  ${done} transactions in blocks ${res.blocks[0]}..${res.blocks[1]}, each re-executed to measure the gas it really needed`));
    console.log(`  billed ${billed.toLocaleString()} gas for ${needed.toLocaleString()} gas of execution: ${yellow(res.wastedPct + "%")} of billed gas paid for nothing`);
    console.log(`  ${floorHits}/${done} transactions were billed the half-limit floor instead of their real usage`);
    console.log(`  fees ${formatUnits(feeWei)} ${rpc.config.nativeSymbol}, of which ${yellow(formatUnits(wasteWei))} ${rpc.config.nativeSymbol} was floor overpayment`);
    console.log(bold("\n  Biggest overpayers"));
    for (const t of res.topSenders) console.log(`  ${t.sender}  ${t.txs} txs  ${formatUnits(BigInt(t.wastedWei))} ${rpc.config.nativeSymbol} wasted`);
    return;
  }

  if (cmd === "verify") {
    const count = Number(f("count") ?? 30);
    const head = await rpc.blockNumber();
    const txs = await sampleTransactions(rpc, head - 5, count, 20_000);
    let ok = 0, frames = 0;
    const results = [];
    for (const t of txs) {
      const v = await verifyTx(rpc, t, { seedFromNode: flags.has("seeded") });
      results.push(v);
      if (v.ok) ok++;
      frames += v.frames;
      if (!ctx.json) console.log(`  ${v.ok ? green("MATCH") : red("DIFF ")} ${t.hash.slice(0, 18)}.. block ${v.block} ${v.frames} frames ${dim(v.mismatches.slice(0, 2).join("; "))}`);
    }
    if (ctx.json) return out({ matched: ok, total: txs.length, frames, results });
    console.log(bold(`\n${ok}/${txs.length} transactions re-executed identically to the QIE node`) + dim(` (${frames} call frames: type, from, to, input, output, error, value, gasUsed; plus logs, status and billed gas)`));
    if (ok < txs.length) process.exitCode = 1;
    return;
  }
}
