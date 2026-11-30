// shadowfork: the developer and CI surface of Shadowfork.
//
//   shadowfork tx <hash>                     explain a mined transaction (call tree, flows, findings)
//   shadowfork scan <address> [--fail-on high]   risk-scan a deployed contract (CI gate)
//   shadowfork preflight <artifact.json...>  will this build run on QIE? static opcode check + live deploy dry-run
//   shadowfork oracles                       QIE Oracle feed health
//   shadowfork probe                         what this QIE RPC actually supports
//   shadowfork policy hash|validate <file>   canonical policy hash, as anchored in PolicyRegistry
//
// Global: --json, --network mainnet|testnet. Exit code 1 when a gate fails.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { chainConfig, explorerTx, type Network } from "../core/chain.ts";
import { checkBytecode, probeOpcodes, simulateDeploy } from "../core/compat.ts";
import { allFeeds, fmtAge } from "../core/oracle.ts";
import { PolicyError, parsePolicy } from "../core/policy.ts";
import { QieRpc, RpcError } from "../core/rpc.ts";
import { scanContract } from "../core/scan.ts";
import { explainTransaction } from "../core/trace.ts";
import { formatUnits } from "../core/tokens.ts";
import type { Frame, Severity } from "../core/types.ts";
import { ENGINE_COMMANDS, runEngineCommand } from "./engine-commands.ts";

const argv = process.argv.slice(2);
const BOOLEAN_FLAGS = new Set(["json", "offline", "profile", "diff", "fail"]);
const flags = new Map<string, string | true>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=");
    if (v !== undefined) flags.set(k, v);
    else if (argv[i + 1] && !argv[i + 1].startsWith("--") && !BOOLEAN_FLAGS.has(k)) flags.set(k, argv[++i]);
    else flags.set(k, true);
  } else pos.push(a);
}
const json = flags.has("json");
const color = !json && process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string | number) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36);
const SEV_ORDER: Severity[] = ["info", "low", "medium", "high", "critical"];
const sevColor = (s: Severity) => (s === "critical" || s === "high" ? red : s === "medium" ? yellow : s === "low" ? cyan : dim)(s.toUpperCase().padEnd(8));

const rpcFor = () => new QieRpc(chainConfig((flags.get("network") as Network) || undefined));
const out = (v: unknown) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));

function printTree(f: Frame, prefix = "", last = true) {
  const fn = f.fn ? `${f.fn}(${(f.args ?? []).map((a) => short(a.value)).join(", ")})` : f.selector ? dim(f.selector) : dim("(no data)");
  const val = f.value !== "0" ? yellow(` {value: ${formatUnits(BigInt(f.value))}}`) : "";
  const err = f.error ? red(` x ${f.revertReason ?? f.error}`) : "";
  const head = f.depth === 0 ? "" : prefix + (last ? "`-- " : "|-- ");
  console.log(`${head}${dim(f.type)} ${cyan(f.toLabel ?? short(f.to ?? "create"))}.${fn}${val}${err} ${dim(`[${f.gasUsed.toLocaleString("en-US")} gas]`)}`);
  f.children.forEach((ch, i) => printTree(ch, f.depth === 0 ? "" : prefix + (last ? "    " : "|   "), i === f.children.length - 1));
}
function short(v: string) {
  return /^0x[0-9a-fA-F]{40}$/.test(v) ? `${v.slice(0, 6)}..${v.slice(-4)}` : v.length > 24 ? v.slice(0, 22) + ".." : v;
}

async function main() {
  const cmd = pos[0];
  if (ENGINE_COMMANDS.has(cmd)) return runEngineCommand(cmd, pos, flags, { json, rpc: rpcFor(), printTree });
  switch (cmd) {
    case "tx": {
      const hash = pos[1];
      if (!hash) throw new Error("usage: shadowfork tx <hash>");
      const rpc = rpcFor();
      const e = await explainTransaction(rpc, hash);
      if (json) return out(e);
      console.log(bold(`\nTransaction ${e.hash}`));
      console.log(`${e.status === "success" ? green("success") : red("reverted")}  block ${e.block}  ${new Date(e.timestamp * 1000).toISOString()}  gas ${e.gasUsed.toLocaleString("en-US")}  fee ${formatUnits(BigInt(e.feeWei))} ${rpc.config.nativeSymbol}`);
      console.log(dim(explorerTx(rpc.config, e.hash)));
      console.log(bold("\nSummary"));
      for (const n of e.narrative) console.log("  " + n.text);
      if (e.tree) {
        console.log(bold(`\nCall tree`) + dim(` (${e.frameCount} frames, depth ${e.maxDepth}, debug_traceTransaction/callTracer)`));
        printTree(e.tree);
      } else console.log(yellow(`\nCall tree unavailable: callTracer ${e.capabilities.callTracer}`));
      if (e.transfers.length) {
        console.log(bold("\nToken transfers"));
        for (const t of e.transfers) console.log(`  ${t.formatted ?? t.amount} ${t.symbol ?? short(t.token)}  ${short(t.from)} -> ${short(t.to)}`);
      }
      if (e.stateChanges.length) {
        console.log(bold("\nState changes") + dim(" (prestateTracer before, end-of-block after)"));
        for (const s of e.stateChanges) {
          const bal = s.balanceBefore !== s.balanceAfter && s.balanceAfter ? ` balance ${formatUnits(BigInt(s.balanceBefore ?? 0))} -> ${formatUnits(BigInt(s.balanceAfter))}` : "";
          console.log(`  ${cyan(s.label ?? s.address)}${bal}${s.storage.length ? `, ${s.storage.length} slot(s)` : ""}`);
          for (const st of s.storage.slice(0, 6)) console.log(dim(`    ${short(st.slot)}  ${BigInt(st.before)} -> ${BigInt(st.after)}`));
        }
      }
      console.log(bold(`\nFindings (${e.findings.length})`));
      for (const f of e.findings) console.log(`  ${sevColor(f.severity)} ${f.title}\n           ${dim(f.detail)}`);
      if (!e.findings.length) console.log(dim("  none"));
      return;
    }

    case "scan": {
      const addr = pos[1];
      if (!addr) throw new Error("usage: shadowfork scan <address> [--fail-on high] [--block N]");
      const r = await scanContract(rpcFor(), addr, { block: flags.has("block") ? Number(flags.get("block")) : undefined, resolveSignatures: !flags.has("offline") });
      const failOn = (flags.get("fail-on") as Severity | undefined) ?? undefined;
      const failed = failOn ? r.findings.some((f) => SEV_ORDER.indexOf(f.severity) >= SEV_ORDER.indexOf(failOn)) : false;
      if (json) out({ ...r, gate: failOn ? { failOn, passed: !failed } : undefined });
      else {
        console.log(bold(`\n${r.address}`) + `  ${r.kind}  ${r.codeSize} bytes  block ${r.block}`);
        console.log(`Grade ${bold(r.grade)}  score ${r.score}/100`);
        if (r.token) console.log(`Token ${r.token.symbol} (${r.token.name}) decimals ${r.token.decimals} supply ${r.token.totalSupply && r.token.decimals !== undefined ? formatUnits(BigInt(r.token.totalSupply), r.token.decimals, 2) : "?"}`);
        if (r.implementation) console.log(`Implementation ${r.implementation}${r.proxyAdmin ? `  admin ${r.proxyAdmin}` : ""}`);
        if (r.owner) console.log(`Owner ${r.owner} (${r.ownerKind})`);
        console.log(dim(`${r.selectors.length} selectors, privileged: ${r.selectors.filter((s) => s.privileged).map((s) => s.signature).join(", ") || "none"}`));
        console.log(bold(`\nFindings (${r.findings.length})`));
        for (const f of r.findings) console.log(`  ${sevColor(f.severity)} ${f.title}\n           ${dim(f.detail)}`);
        if (!r.findings.length) console.log(dim("  none"));
        if (failOn) console.log(failed ? red(`\nGATE FAILED: findings at or above ${failOn}`) : green(`\nGATE PASSED (fail-on ${failOn})`));
      }
      if (failed) process.exitCode = 1;
      return;
    }

    case "preflight": {
      const files = pos.slice(1);
      if (!files.length) throw new Error("usage: shadowfork preflight <hardhat-or-foundry-artifact.json...> [--offline]");
      const rpc = rpcFor();
      const results = [];
      for (const f of files) {
        const a = JSON.parse(readFileSync(f, "utf8"));
        const creation: string = typeof a.bytecode === "string" ? a.bytecode : a.bytecode?.object;
        const runtime: string = typeof a.deployedBytecode === "string" ? a.deployedBytecode : a.deployedBytecode?.object;
        const name = a.contractName ?? basename(f, ".json");
        const stat = checkBytecode(runtime && runtime !== "0x" ? runtime : creation);
        const ctorInputs = (a.abi ?? []).find((x: { type: string }) => x.type === "constructor")?.inputs?.length ?? 0;
        const live = flags.has("offline") ? null : ctorInputs > 0 ? { skipped: "constructor takes arguments; static check only" } : await simulateDeploy(rpc, creation, flags.get("from") as string | undefined);
        const ok = stat.ok && (!live || !("ok" in live) || live.ok);
        results.push({ name, file: f, ok, static: stat, liveDeploy: live });
      }
      if (json) out({ chainId: rpc.config.chainId, results });
      else {
        console.log(bold(`\nQIE preflight`) + dim(` (target EVM: shanghai, chain ${rpc.config.chainId})`));
        for (const r of results) {
          console.log(`\n${r.ok ? green("PASS") : red("FAIL")} ${bold(r.name)} ${dim(r.file)}`);
          for (const i of r.static.issues) console.log(red(`  ${i.opcode} (${i.eip}) at pc ${i.pcs.slice(0, 5).join(", ")}${i.pcs.length > 5 ? "..." : ""}: not supported on QIE`));
          if (r.static.hint) console.log(yellow(`  fix: ${r.static.hint}`));
          if (r.liveDeploy && "ok" in r.liveDeploy) console.log(r.liveDeploy.ok ? green(`  live deploy dry-run on QIE: ok, ${r.liveDeploy.runtimeBytes} bytes, ~${r.liveDeploy.gasEstimate?.toLocaleString("en-US")} gas`) : red(`  live deploy dry-run on QIE: ${r.liveDeploy.error}`));
          else if (r.liveDeploy) console.log(dim(`  live deploy dry-run: ${(r.liveDeploy as { skipped: string }).skipped}`));
        }
      }
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }

    case "oracles": {
      const feeds = await allFeeds(rpcFor());
      if (json) return out(feeds);
      console.log(bold("\nQIE Oracle feeds") + dim(" (latestRoundData + observed AnswerUpdated history)"));
      for (const f of feeds) {
        const st = f.status === "fresh" ? green(f.status) : f.status === "late" ? yellow(f.status) : red(f.status);
        console.log(`  ${f.symbol.padEnd(5)} $${String(f.price).padEnd(14)} ${st.padEnd(color ? 14 : 6)} age ${fmtAge(f.ageSec).padEnd(6)} heartbeat ${f.observedHeartbeatSec ? fmtAge(f.observedHeartbeatSec) : "?"}  ${dim(f.address)}`);
      }
      if (feeds.some((f) => f.status === "stale" || f.status === "unreadable")) process.exitCode = flags.has("fail-on") ? 1 : 0;
      return;
    }

    case "probe": {
      const rpc = rpcFor();
      const head = await rpc.blockNumber();
      const checks: [string, () => Promise<unknown>][] = [
        ["eth_chainId", () => rpc.call("eth_chainId")],
        ["eth_getLogs (10k window)", () => rpc.call("eth_getLogs", [{ fromBlock: "0x" + (head - 9999).toString(16), toBlock: "0x" + head.toString(16), address: "0x0000000000000000000000000000000000000000" }])],
        ["eth_getLogs (10,002 blocks)", () => rpc.call("eth_getLogs", [{ fromBlock: "0x" + (head - 10001).toString(16), toBlock: "0x" + head.toString(16), address: "0x0000000000000000000000000000000000000000" }])],
        ["eth_call 1M blocks back (archive)", () => rpc.call("eth_getBalance", ["0x0000000000000000000000000000000000000000", "0x" + (head - 1_000_000).toString(16)])],
        ["debug_traceTransaction", () => rpc.call("debug_traceTransaction", ["0x" + "00".repeat(32), { tracer: "callTracer" }])],
        ["debug_traceCall", () => rpc.call("debug_traceCall", [{ data: "0x" }, "latest", { tracer: "callTracer" }])],
        ["trace_transaction", () => rpc.call("trace_transaction", ["0x" + "00".repeat(32)])],
        ["eth_subscribe (HTTP)", () => rpc.call("eth_subscribe", ["newHeads"])],
        ["eth_newFilter", () => rpc.call("eth_newFilter", [{ fromBlock: "latest" }])],
      ];
      const rows: { check: string; result: string; ok: boolean }[] = [];
      for (const [name, fn] of checks) {
        try {
          await fn();
          rows.push({ check: name, result: "supported", ok: true });
        } catch (e) {
          const msg = (e as Error).message;
          // A "not found" error from a tracer still means the method exists; -32601 means it does not.
          const missing = e instanceof RpcError && e.code === -32601;
          const exists = !missing && /not found|genesis is not traceable/i.test(msg);
          rows.push({ check: name, result: exists ? "supported" : msg.slice(0, 90), ok: exists });
        }
      }
      const ops = await probeOpcodes(rpc);
      if (json) return out({ chainId: rpc.config.chainId, endpoint: rpc.config.rpcUrls[0], head, methods: rows, opcodes: ops });
      console.log(bold(`\nQIE RPC capability probe`) + dim(`  ${rpc.config.rpcUrls[0]}  head ${head}`));
      for (const r of rows) console.log(`  ${r.ok ? green("yes") : red(" no")}  ${r.check.padEnd(34)} ${dim(r.ok ? "" : r.result)}`);
      console.log(bold("\nEVM opcodes") + dim(" (eth_call deploy simulation)"));
      for (const o of ops) console.log(`  ${o.supported ? green("yes") : red(" no")}  ${o.opcode}`);
      return;
    }

    case "policy": {
      const sub = pos[1];
      const file = pos[2];
      if (!file || !["hash", "validate"].includes(sub)) throw new Error("usage: shadowfork policy hash|validate <file.yml>");
      const p = parsePolicy(readFileSync(file, "utf8"));
      if (json) return out({ name: p.policy.name, policyId: p.policyId, contentHash: p.contentHash, rules: p.policy.rules.length, dryRun: p.policy.dry_run });
      console.log(`${green("valid")} ${bold(p.policy.name)}  ${p.policy.rules.length} rules, ${p.policy.contracts.length} contracts, ${p.policy.dry_run ? "dry-run" : yellow("LIVE responses")}`);
      console.log(`policyId    ${p.policyId}`);
      console.log(`contentHash ${p.contentHash}`);
      return;
    }

    default:
      console.log(`Shadowfork CLI

  Execution engine (local EVM over QIE archive state):
  shadowfork rpc [--port 8545]                 RPC endpoint: debug_traceCall, eth_simulateV1, overrides; forwards the rest
  shadowfork simulate --from A --to B --data 0x.. [--value wei] [--block N]
                                             trace an unsigned tx: call tree, asset changes, gas advice
  shadowfork replay <hash> [--profile]         re-execute a mined tx locally and diff it against the node
  shadowfork regress <address> <artifact.json|0xRuntime> [--limit 50] [--fail]
                                             replay real history against candidate code; exit 1 on behaviour change
  shadowfork gas-audit [--blocks 2000]         what QIE's half-the-limit fee floor costs senders
  shadowfork verify [--count 30]               differential check of the engine against the QIE node

  Before you sign, and before you upgrade:
  shadowfork preview --from A --to B --data 0x.. [--value wei]
                                             what you send, receive and approve, contracts, fee, warnings
  shadowfork sandwich --from A --to ROUTER --data 0x.. --value wei
                                             front-run/back-run exposure of a QIEDEX swap
  shadowfork layout <address|old.json> <new.json>
                                             storage layout check (recompiles the verified source)
  shadowfork fuzz <token> [candidate.json] [--sequences 8] [--steps 12] [--seed n]
                                             ERC-20 invariant fuzzing on a fork of mainnet

  Analysis:
  shadowfork tx <hash>                         explain a mined transaction
  shadowfork scan <address> [--fail-on high]   risk-scan a deployed contract (CI gate)
  shadowfork preflight <artifact.json...>      will this build run on QIE? (opcodes + live deploy dry-run)
  shadowfork oracles                           QIE Oracle feed health
  shadowfork probe                             what this QIE RPC supports
  shadowfork policy hash|validate <file.yml>   canonical policy hash

  flags: --json  --network mainnet|testnet`);
  }
}

main().catch((e) => {
  if (e instanceof PolicyError) console.error(red(e.message));
  else if (e instanceof RpcError) console.error(red(`RPC error ${e.code}: ${e.message}`));
  else console.error(red((e as Error).message));
  process.exitCode = 2;
});
