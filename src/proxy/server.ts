// Shadowfork RPC: a drop-in JSON-RPC endpoint for QIE that adds what the public nodes lack.
//
// Point Foundry, Hardhat, viem, ethers or a wallet at it instead of rpc1mainnet.qie.digital:
//
//   debug_traceCall            trace an UNSIGNED transaction (QIE nodes: -32601 not available)
//   eth_simulateV1             multi-call simulation with state and block overrides
//   eth_call (3rd param)       state overrides, executed locally
//   debug_traceTransaction     callTracer withLog and prestateTracer diffMode actually work
//                              (QIE nodes silently ignore both); tracerConfig may be an object
//   shadowfork_simulate          rich report: trace, asset changes, gas advice, profile
//   shadowfork_replay            re-execute a mined tx locally, with the same report
//   everything else            forwarded to QIE with endpoint failover (batches supported)

import Fastify from "fastify";
import { chainConfig } from "../core/chain.ts";
import { QieRpc, RpcError } from "../core/rpc.ts";
import { replayTransaction, traceCall, type CallRequest, type StateOverride, type TracerConfig } from "../engine/engine.ts";
import { assetChanges, gasAdvice, oracleReads, simulateV1 } from "../engine/simulate.ts";
import { labelFor } from "../core/abi.ts";
import { regress } from "../engine/regress.ts";
import { explainFailure } from "../engine/explain.ts";
import { previewTransaction } from "../engine/preview.ts";
import { sandwichExposure } from "../engine/sandwich.ts";
import { compareLayouts, layoutFromArtifact, layoutFromExplorer } from "../engine/layout.ts";
import { fuzzToken } from "../engine/fuzz.ts";
import { checkBytecode, simulateDeploy } from "../core/compat.ts";

type Req = { jsonrpc: "2.0"; id: number | string | null; method: string; params?: unknown[] };

export interface ProxyStats {
  started: number;
  local: Record<string, number>;
  forwarded: number;
  errors: number;
}

export function createProxy(rpc = new QieRpc(chainConfig(), "live")) {
  const stats: ProxyStats = { started: Date.now(), local: {}, forwarded: 0, errors: 0 };

  async function blockNum(tag: unknown): Promise<number> {
    if (tag === undefined || tag === null || tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized") return rpc.blockNumber();
    if (typeof tag === "object" && tag && "blockNumber" in tag) return Number((tag as { blockNumber: string }).blockNumber);
    if (typeof tag === "string" && tag.startsWith("0x") && tag.length === 66) {
      const b = await rpc.call<{ number: string }>("eth_getBlockByHash", [tag, false]);
      return Number(b.number);
    }
    return Number(tag);
  }

  function normTrace(cfg: unknown): TracerConfig & { stateOverrides?: Record<string, StateOverride> } {
    const c = (cfg ?? {}) as Record<string, unknown>;
    const tc = typeof c.tracerConfig === "string" ? JSON.parse(c.tracerConfig as string) : (c.tracerConfig ?? {});
    return { tracer: (c.tracer as TracerConfig["tracer"]) ?? "callTracer", tracerConfig: tc, stateOverrides: c.stateOverrides as Record<string, StateOverride> | undefined };
  }

  function shape(r: Awaited<ReturnType<typeof traceCall>>, tracer?: string) {
    if (tracer === "prestateTracer") return r.diff ?? r.prestate;
    return r.callTrace;
  }

  const local: Record<string, (p: unknown[]) => Promise<unknown>> = {
    async debug_traceCall([call, tag, cfg]) {
      const t = normTrace(cfg);
      const r = await traceCall(rpc, call as CallRequest, await blockNum(tag), t, t.stateOverrides);
      return shape(r, t.tracer);
    },

    async debug_traceTransaction([hash, cfg]) {
      const t = normTrace(cfg);
      const wantsLocal = t.tracer === "prestateTracer" ? !!(t.tracerConfig as { diffMode?: boolean }).diffMode : !!(t.tracerConfig as { withLog?: boolean }).withLog;
      if (!wantsLocal) {
        // The node handles this case correctly once the config is a string.
        return rpc.call("debug_traceTransaction", [hash, { ...(cfg as object), tracerConfig: JSON.stringify(t.tracerConfig ?? {}) }]);
      }
      const r = await replayTransaction(rpc, hash as string, t);
      return t.tracer === "prestateTracer" ? r.diff : r.callTrace;
    },

    async eth_simulateV1([payload, tag]) {
      return simulateV1(rpc, payload as never, await blockNum(tag));
    },

    async eth_call(p) {
      const [call, tag, overrides] = p as [CallRequest, unknown, Record<string, StateOverride> | undefined];
      if (!overrides) return FORWARD;
      const r = await traceCall(rpc, call, await blockNum(tag), { tracer: "callTracer" }, overrides);
      if (r.status !== "success") throw new RpcError(r.revertReason ? `execution reverted: ${r.revertReason}` : (r.error ?? "execution reverted"), 3, r.returnValue);
      return r.returnValue;
    },

    async shadowfork_simulate([call, tag, opts]) {
      const o = (opts ?? {}) as { stateOverrides?: Record<string, StateOverride>; profile?: boolean };
      const block = await blockNum(tag);
      const r = await traceCall(rpc, call as CallRequest, block, { tracer: "shadowforkTracer", tracerConfig: { withLog: true } }, o.stateOverrides, { profile: o.profile ?? true });
      return {
        block,
        status: r.status,
        error: r.error,
        revertReason: r.revertReason,
        returnValue: r.returnValue,
        gas: gasAdvice(r.gasUsed, Number((call as CallRequest).gas ?? r.gasLimit)),
        assetChanges: await assetChanges(rpc, r.callTrace, r.logs),
        oracleReads: oracleReads(r.callTrace, r.blockTimestamp, labelFor),
        failure: r.status === "success" ? undefined : await explainFailure(r.callTrace),
        trace: r.callTrace,
        stateDiff: r.diff,
        profile: r.profile,
        fork: r.fork,
      };
    },

    async shadowfork_replay([hash, opts]) {
      const o = (opts ?? {}) as { profile?: boolean };
      const r = await replayTransaction(rpc, hash as string, { tracer: "shadowforkTracer", tracerConfig: { withLog: true } }, { profile: o.profile ?? true });
      return { ...r, gas: gasAdvice(r.gasUsed, r.gasLimit), assetChanges: await assetChanges(rpc, r.callTrace, r.logs), oracleReads: oracleReads(r.callTrace, r.blockTimestamp, labelFor), failure: await explainFailure(r.callTrace) };
    },

    /** Will this build run on QIE? Static opcode check + live deploy dry-run (no constructor args). */
    async shadowfork_preflight([artifact]) {
      const a = (artifact ?? {}) as { bytecode?: string; deployedBytecode?: string; abi?: { type: string; inputs?: unknown[] }[] };
      if (!a.bytecode?.startsWith("0x")) throw new RpcError("expected { bytecode, deployedBytecode?, abi? }", -32602);
      const stat = checkBytecode(a.deployedBytecode && a.deployedBytecode !== "0x" ? a.deployedBytecode : a.bytecode);
      const ctorArgs = (a.abi ?? []).find((x) => x.type === "constructor")?.inputs?.length ?? 0;
      const live = ctorArgs > 0 ? null : await simulateDeploy(rpc, a.bytecode);
      return { ok: stat.ok && (!live || live.ok), static: stat, liveDeploy: live, liveSkipped: ctorArgs > 0 ? "constructor takes arguments" : undefined };
    },

    /** Replay the contract's real history against candidate runtime code. Can take a minute. */
    async shadowfork_regress([address, runtime, opts]) {
      const o = (opts ?? {}) as { limit?: number };
      return regress(rpc, { address: address as string, candidateRuntime: runtime as string, limit: Math.min(o.limit ?? 25, 100) });
    },

    /** What a wallet should show before signing: sends, receives, allowances, contracts, fee, warnings. */
    async shadowfork_preview([call, tag, opts]) {
      const o = (opts ?? {}) as { stateOverrides?: Record<string, StateOverride> };
      return previewTransaction(rpc, call as CallRequest, await blockNum(tag), o.stateOverrides);
    },

    /** Why a call fails: the failing frame, the decoded reason and a suggested fix. */
    async shadowfork_explain([call, tag, opts]) {
      const o = (opts ?? {}) as { stateOverrides?: Record<string, StateOverride> };
      const r = await traceCall(rpc, call as CallRequest, await blockNum(tag), { tracer: "callTracer" }, o.stateOverrides);
      return explainFailure(r.callTrace);
    },

    /** Sandwich exposure of a router swap, measured on forks. */
    async shadowfork_sandwich([call, tag]) {
      return sandwichExposure(rpc, call as CallRequest, await blockNum(tag));
    },

    /** Storage layout compatibility: old layout from a deployed address (verified source) or an artifact. */
    async shadowfork_layout([oldRef, newArtifact]) {
      const newLayout = layoutFromArtifact(newArtifact as Record<string, unknown>);
      if (!newLayout) throw new RpcError("the new artifact has no storageLayout (compile with outputSelection storageLayout)", -32602);
      const oldLayout = typeof oldRef === "string" ? (await layoutFromExplorer(oldRef)).layout : layoutFromArtifact(oldRef as Record<string, unknown>);
      if (!oldLayout) throw new RpcError("the old artifact has no storageLayout", -32602);
      return compareLayouts(oldLayout, newLayout);
    },

    /** ERC-20 invariant fuzzing on a fork, against deployed or candidate code. */
    async shadowfork_fuzz([token, opts]) {
      const o = (opts ?? {}) as { candidateRuntime?: string; sequences?: number; steps?: number; seed?: number };
      return fuzzToken(rpc, token as string, { ...o, sequences: Math.min(o.sequences ?? 6, 20), steps: Math.min(o.steps ?? 12, 40) });
    },

    async shadowfork_capabilities() {
      return {
        chainId: rpc.config.chainId,
        upstream: rpc.config.rpcUrls,
        local: Object.keys(local),
        evmRules: "paris + EIP-3855 (PUSH0); no EIP-3860, no EIP-3651, no EIP-1153/5656 (measured on QIE mainnet)",
        feeModel: "charged = max(gasUsed, gasLimit / 2)",
        stats,
      };
    },
  };

  async function handle(req: Req): Promise<unknown> {
    const fn = local[req.method];
    try {
      if (fn) {
        const out = await fn(req.params ?? []);
        if (out !== FORWARD) {
          stats.local[req.method] = (stats.local[req.method] ?? 0) + 1;
          return { jsonrpc: "2.0", id: req.id, result: out };
        }
      }
      stats.forwarded++;
      const result = await rpc.call(req.method, req.params ?? []);
      return { jsonrpc: "2.0", id: req.id, result };
    } catch (e) {
      stats.errors++;
      const err = e as RpcError;
      return { jsonrpc: "2.0", id: req.id, error: { code: typeof err.code === "number" && err.code !== -1 ? err.code : -32000, message: err.message, ...(err.data ? { data: err.data } : {}) } };
    }
  }

  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });
  app.post("/", async (req) => {
    const body = req.body as Req | Req[];
    return Array.isArray(body) ? Promise.all(body.map(handle)) : handle(body);
  });
  app.get("/", async () => ({ name: "Shadowfork RPC for QIE", chainId: rpc.config.chainId, methods: Object.keys(local), docs: "POST JSON-RPC here" }));
  return { app, handle, stats, rpc };
}

const FORWARD = Symbol("forward");

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8545);
  const { app, rpc } = createProxy();
  await app.listen({ port, host: process.env.HOST || "127.0.0.1" });
  console.log(`Shadowfork RPC for QIE (chain ${rpc.config.chainId}) on http://${process.env.HOST || "127.0.0.1"}:${port}  -> upstream ${rpc.config.rpcUrls[0]}`);
}
