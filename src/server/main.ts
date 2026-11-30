// HTTP API + live stream + dashboard, in one process.

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeFunctionResult, encodeFunctionData, isAddress, isHash, parseAbi } from "viem";
import { checkBytecode, probeOpcodes, simulateDeploy } from "../core/compat.ts";
import { PolicyError, parsePolicy } from "../core/policy.ts";
import { rpc as sharedRpc, RpcError } from "../core/rpc.ts";
import { scanContract } from "../core/scan.ts";
import { buildFrame, explainTransaction } from "../core/trace.ts";
import { Monitor } from "./monitor.ts";
import { StatusTracker } from "./status.ts";
import { createProxy } from "../proxy/server.ts";
import { regress, type RegressionCase } from "../engine/regress.ts";
import { diffTraces } from "../engine/verify.ts";
import type { CallFrameOut } from "../engine/tracer.ts";
import { randomUUID } from "node:crypto";
import { Store } from "./store.ts";

const rpc = sharedRpc();
const store = new Store();
const monitor = new Monitor(rpc, store);
const status = new StatusTracker(rpc);
monitor.loadPolicyDir(resolve("policies"));

// When our contracts are deployed, watch them and enforce the treasury policy on them.
const deployment = (() => {
  const f = resolve(`contracts/deployments/${{ mainnet: "qieMainnet", testnet: "qieTestnet", local: "localhost.local" }[rpc.config.network]}.json`);
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, "utf8")) as { contracts: Record<string, string>; policy?: { policyId: string; contentHash: string; tx: string } };
})();
const registryAddress = process.env.SHADOWFORK_POLICY_REGISTRY || deployment?.contracts.PolicyRegistry || null;
if (deployment) {
  const c = deployment.contracts;
  const src = readFileSync(resolve("policies/examples/treasury-guard.yml"), "utf8").replace("contracts: []", `contracts:\n  - "${c.GuardedVault}"\n  - "${c.TreasuryGuard}"`);
  monitor.upsertPolicy(src);
  monitor.watch(c.GuardedVault, "GuardedVault");
  monitor.watch(c.TreasuryGuard, "TreasuryGuard");
  monitor.watch(c.PolicyRegistry, "PolicyRegistry");
  process.env.SHADOWFORK_GUARD_ADDRESS ||= c.TreasuryGuard;
  process.env.SHADOWFORK_GUARDED_ACCOUNT ||= c.GuardedVault;
}

/** Read the on-chain PolicyRegistry: is this exact content hash the latest published version? */
async function anchorStatus(policyId: string, contentHash: string) {
  if (!registryAddress) return null;
  try {
    const data = encodeFunctionData({ abi: REGISTRY_ABI, functionName: "latest", args: [policyId as `0x${string}`] });
    const out = await rpc.ethCall(registryAddress, data);
    const [version, v] = decodeFunctionResult({ abi: REGISTRY_ABI, functionName: "latest", data: out as `0x${string}` }) as unknown as [bigint, { contentHash: string; publishedAt: bigint; blockNumber: bigint }];
    return { registry: registryAddress, onchainVersion: Number(version), onchainHash: v.contentHash, publishedBlock: Number(v.blockNumber), matches: v.contentHash.toLowerCase() === contentHash.toLowerCase() };
  } catch (e) {
    return { registry: registryAddress, error: (e as Error).message };
  }
}
const REGISTRY_ABI = parseAbi(["function latest(bytes32 policyId) view returns (uint64 version, (bytes32 contentHash, uint64 publishedAt, uint64 blockNumber, string uri) v)"]);

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || "info" }, bodyLimit: 256 * 1024 });

// Small in-memory caches: explanations and scans are deterministic for a mined tx / pinned block.
const txCache = new Map<string, unknown>();
const scanCache = new Map<string, { at: number; v: unknown }>();

function fail(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, e: unknown) {
  if (e instanceof RpcError) {
    const code = e.code === 404 ? 404 : e.code === 409 ? 409 : e.code === -1 ? 503 : 422;
    return reply.code(code).send({ error: e.message, rpcCode: e.code, endpoint: e.endpoint });
  }
  if (e instanceof PolicyError) return reply.code(400).send({ error: "invalid policy", issues: e.issues });
  return reply.code(500).send({ error: (e as Error).message });
}

app.get("/api/health", async () => ({
  ok: !monitor.status.lastError,
  chain: { id: rpc.config.chainId, network: rpc.config.network, explorer: rpc.config.explorer },
  mode: rpc.mode,
  runtime: monitor.status,
  endpoints: rpc.health,
  unsupportedMethods: [...rpc.unsupported],
}));

app.get<{ Params: { hash: string } }>("/api/tx/:hash", async (req, reply) => {
  const h = req.params.hash.toLowerCase();
  if (!isHash(h)) return reply.code(400).send({ error: "expected a 32-byte transaction hash" });
  try {
    if (!txCache.has(h)) {
      const exp = await explainTransaction(rpc, h);
      if (txCache.size > 200) txCache.delete(txCache.keys().next().value!);
      txCache.set(h, exp);
    }
    return txCache.get(h);
  } catch (e) {
    return fail(reply, e);
  }
});

app.get<{ Params: { address: string }; Querystring: { block?: string } }>("/api/scan/:address", async (req, reply) => {
  const a = req.params.address;
  if (!isAddress(a, { strict: false })) return reply.code(400).send({ error: "expected an address" });
  const key = `${a.toLowerCase()}:${req.query.block ?? "latest"}`;
  const c = scanCache.get(key);
  if (c && Date.now() - c.at < 60_000) return c.v;
  try {
    const v = await scanContract(rpc, a, { block: req.query.block ? Number(req.query.block) : undefined, resolveSignatures: true });
    scanCache.set(key, { at: Date.now(), v });
    return v;
  } catch (e) {
    return fail(reply, e);
  }
});

app.get("/api/oracles", async () => ({ sweptAt: monitor.status.oracleSweepAt, feeds: monitor.oracles }));

app.get("/api/contracts", async () => ({ contracts: store.watched(), stats: store.eventStats() }));
app.post<{ Body: { address?: string; label?: string } }>("/api/contracts", async (req, reply) => {
  const a = req.body?.address;
  if (!a || !isAddress(a, { strict: false })) return reply.code(400).send({ error: "expected { address }" });
  monitor.watch(a, req.body.label?.slice(0, 64));
  return { ok: true, watched: store.watched().length };
});

app.get<{ Querystring: { address?: string; limit?: string } }>("/api/events", async (req) => ({
  events: store.events({ address: req.query.address, limit: req.query.limit ? Number(req.query.limit) : 100 }),
}));

app.get<{ Querystring: { limit?: string } }>("/api/alerts", async (req) => ({ alerts: store.alerts(req.query.limit ? Number(req.query.limit) : 100) }));
app.get<{ Params: { id: string } }>("/api/alerts/:id", async (req, reply) => store.alert(req.params.id) ?? reply.code(404).send({ error: "not found" }));

app.get("/api/policies", async () => ({
  policies: await Promise.all(monitor.policies.map(async (p) => ({
    anchor: await anchorStatus(p.compiled.policyId, p.compiled.contentHash),
    name: p.compiled.policy.name,
    policyId: p.compiled.policyId,
    version: p.version,
    contentHash: p.compiled.contentHash,
    dryRun: p.compiled.policy.dry_run,
    rules: p.compiled.policy.rules,
    contracts: p.compiled.policy.contracts,
    source: p.source,
    history: store.policyHistory(p.compiled.policyId),
  }))),
  registry: registryAddress,
  deployment: deployment?.contracts ?? null,
}));

/** Validate and hash without saving: what the editor and the CLI use. */
app.post<{ Body: { source?: string } }>("/api/policies/validate", async (req, reply) => {
  try {
    const c = parsePolicy(req.body?.source ?? "");
    return { ok: true, policyId: c.policyId, contentHash: c.contentHash, canonical: c.canonical, policy: c.policy };
  } catch (e) {
    return fail(reply, e);
  }
});

app.post<{ Body: { source?: string } }>("/api/policies", async (req, reply) => {
  if (process.env.SHADOWFORK_ADMIN_TOKEN && req.headers.authorization !== `Bearer ${process.env.SHADOWFORK_ADMIN_TOKEN}`)
    return reply.code(401).send({ error: "admin token required" });
  try {
    const { compiled, version } = monitor.upsertPolicy(req.body?.source ?? "");
    return { ok: true, policyId: compiled.policyId, version, contentHash: compiled.contentHash };
  } catch (e) {
    return fail(reply, e);
  }
});

app.get("/api/verification", async () => {
  const read = (f: string) => {
    try {
      return existsSync(resolve(f)) ? JSON.parse(readFileSync(resolve(f), "utf8")) : null;
    } catch {
      return null; // being written
    }
  };
  const strip = (d: { results?: unknown[] } | null) => (d ? { ...d, results: undefined } : null);
  return { engine: strip(read("docs/verification/engine-lazy.json")), gasAudit: read("docs/verification/gas-audit.json") };
});

app.get("/api/recent-txs", async () => {
  const rows = store.events({ limit: 300 }) as unknown as { tx: string; event: string | null; address: string; block: number }[];
  const seen = new Map<string, { hash: string; event: string | null; address: string; block: number }>();
  for (const r of rows) if (!seen.has(r.tx)) seen.set(r.tx, { hash: r.tx, event: r.event, address: r.address, block: r.block });
  return { txs: [...seen.values()].slice(0, 12) };
});

/** Will this build run on QIE? Accepts a Hardhat/Foundry artifact or raw bytecode. */
app.post<{ Body: { artifact?: Record<string, unknown>; bytecode?: string; name?: string } }>("/api/preflight", { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
  const a = req.body?.artifact as Record<string, any> | undefined;
  const creation: string | undefined = req.body?.bytecode ?? (typeof a?.bytecode === "string" ? a.bytecode : a?.bytecode?.object);
  const runtime: string | undefined = typeof a?.deployedBytecode === "string" ? a.deployedBytecode : a?.deployedBytecode?.object;
  if (!creation || !/^0x[0-9a-fA-F]*$/.test(creation)) return reply.code(400).send({ error: "expected { artifact } with bytecode, or { bytecode }" });
  const stat = checkBytecode(runtime && runtime !== "0x" ? runtime : creation);
  const ctorArgs = ((a?.abi as { type: string; inputs?: unknown[] }[] | undefined) ?? []).find((x) => x.type === "constructor")?.inputs?.length ?? 0;
  const live = ctorArgs > 0 ? null : await simulateDeploy(rpc, creation);
  return { name: req.body?.name ?? a?.contractName ?? "bytecode", ok: stat.ok && (!live || live.ok), static: stat, liveDeploy: live, liveSkipped: ctorArgs > 0 ? "constructor takes arguments; static check only" : undefined };
});

let probeCache: { at: number; v: unknown } | null = null;
app.get("/api/probe", async () => {
  if (probeCache && Date.now() - probeCache.at < 10 * 60_000) return probeCache.v;
  const v = { chainId: rpc.config.chainId, opcodes: await probeOpcodes(rpc), unsupportedMethods: [...rpc.unsupported] };
  probeCache = { at: Date.now(), v };
  return v;
});

// ── Execution engine: the RPC endpoint and the playground API ──
const proxy = createProxy(rpc);
app.post("/rpc", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
  const b = req.body as never;
  return Array.isArray(b) ? Promise.all((b as never[]).map((x) => proxy.handle(x))) : proxy.handle(b);
});
app.get("/rpc", async () => ({ name: "Shadowfork RPC for QIE", chainId: rpc.config.chainId, usage: "POST JSON-RPC here", stats: proxy.stats }));

app.post<{ Body: { call?: Record<string, string>; block?: number; balance?: string } }>("/api/simulate", async (req, reply) => {
  const call = req.body?.call;
  if (!call?.to && !call?.data) return reply.code(400).send({ error: "expected { call: { from, to, data, value?, gas? } }" });
  const overrides = req.body?.balance && call.from ? { stateOverrides: { [call.from]: { balance: "0x" + BigInt(req.body.balance).toString(16) } } } : {};
  const r = (await proxy.handle({ jsonrpc: "2.0", id: 1, method: "shadowfork_simulate", params: [call, req.body?.block ?? "latest", { ...overrides, profile: true }] })) as { result?: unknown; error?: { message: string } };
  if (r.error) return reply.code(422).send({ error: r.error.message });
  const res = r.result as { trace: CallFrameOut | null };
  return { ...res, tree: res.trace ? await buildFrame(res.trace as never, "0", 0) : null };
});

app.get<{ Params: { hash: string } }>("/api/replay/:hash", async (req, reply) => {
  if (!isHash(req.params.hash)) return reply.code(400).send({ error: "expected a transaction hash" });
  const r = (await proxy.handle({ jsonrpc: "2.0", id: 1, method: "shadowfork_replay", params: [req.params.hash] })) as { result?: Record<string, unknown>; error?: { message: string } };
  if (r.error) return reply.code(422).send({ error: r.error.message });
  const node = await rpc.call<CallFrameOut>("debug_traceTransaction", [req.params.hash, { tracer: "callTracer" }]).catch(() => null);
  const ct = r.result!.callTrace as CallFrameOut;
  return { ...r.result, tree: ct ? await buildFrame(ct as never, "0", 0) : null, nodeAgreement: node ? diffTraces(ct, node) : null };
});

// Regression runs take tens of seconds: run as a job, poll for progress.
const jobs = new Map<string, { status: "running" | "done" | "failed"; cases: RegressionCase[]; report?: unknown; error?: string; startedAt: number }>();
app.post<{ Body: { address?: string; runtime?: string; limit?: number } }>("/api/regress", async (req, reply) => {
  const { address, runtime } = req.body ?? {};
  if (!address || !isAddress(address, { strict: false }) || !runtime?.startsWith("0x")) return reply.code(400).send({ error: "expected { address, runtime: 0x... }" });
  const id = randomUUID();
  const job = { status: "running" as const, cases: [] as RegressionCase[], startedAt: Date.now() } as { status: "running" | "done" | "failed"; cases: RegressionCase[]; report?: unknown; error?: string; startedAt: number };
  jobs.set(id, job);
  regress(rpc, { address, candidateRuntime: runtime, limit: Math.min(req.body?.limit ?? 25, 100), onCase: (c) => job.cases.push(c) })
    .then((r) => Object.assign(job, { status: "done", report: r }))
    .catch((e) => Object.assign(job, { status: "failed", error: (e as Error).message }));
  return { id };
});
app.get<{ Params: { id: string } }>("/api/regress/:id", async (req, reply) => jobs.get(req.params.id) ?? reply.code(404).send({ error: "no such job" }));

app.get("/api/status", async () => ({
  chain: rpc.config.chainId,
  uptimeSec: Math.round((Date.now() - status.started) / 1000),
  head: monitor.status.head,
  endpoints: rpc.health,
  rpc: proxy.stats,
  verification: status.summary(),
  evmRules: "paris + EIP-3855",
  feeModel: "max(gasUsed, gasLimit / 2)",
}));
app.post("/api/status/verify", async (req, reply) => {
  if (process.env.SHADOWFORK_ADMIN_TOKEN && req.headers.authorization !== `Bearer ${process.env.SHADOWFORK_ADMIN_TOKEN}`) return reply.code(401).send({ error: "admin token required" });
  return (await status.runOnce()) ?? { running: true };
});

// Server-sent events: alerts, indexed events, status. One-way, survives proxies.
app.get("/api/stream", (req, reply) => {
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  const send = (type: string) => (data: unknown) => reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const handlers = { alert: send("alert"), event: send("event"), status: send("status"), oracles: send("oracles") };
  for (const [k, h] of Object.entries(handlers)) monitor.on(k, h);
  const ping = setInterval(() => reply.raw.write(": ping\n\n"), 20_000);
  req.raw.on("close", () => {
    clearInterval(ping);
    for (const [k, h] of Object.entries(handlers)) monitor.off(k, h);
  });
});

const dist = resolve("web/dist");
if (existsSync(dist)) {
  await app.register(fastifyStatic, { root: dist });
  // /app/* is the tools app (hash-routed), /docs/* and / are static pages
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" }) : req.url.startsWith("/app") ? reply.sendFile("app/index.html") : reply.code(404).sendFile("index.html"),
  );
}

const port = Number(process.env.PORT || 8787);
await app.listen({ port, host: process.env.HOST || "0.0.0.0" });
if (process.env.SHADOWFORK_INDEXER !== "0") monitor.start();
status.start();
app.log.info(`Shadowfork on :${port}, chain ${rpc.config.chainId}, ${store.watched().length} contracts watched, ${monitor.policies.length} policies`);

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { monitor.stop(); app.close().then(() => process.exit(0)); });
void join;
