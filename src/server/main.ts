// HTTP API + live stream + dashboard, in one process.

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isAddress, isHash } from "viem";
import { PolicyError, parsePolicy } from "../core/policy.ts";
import { rpc as sharedRpc, RpcError } from "../core/rpc.ts";
import { scanContract } from "../core/scan.ts";
import { explainTransaction } from "../core/trace.ts";
import { Sentinel } from "./sentinel.ts";
import { Store } from "./store.ts";

const rpc = sharedRpc();
const store = new Store();
const sentinel = new Sentinel(rpc, store);
sentinel.loadPolicyDir(resolve("policies"));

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
  ok: !sentinel.status.lastError,
  chain: { id: rpc.config.chainId, network: rpc.config.network, explorer: rpc.config.explorer },
  mode: rpc.mode,
  runtime: sentinel.status,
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

app.get("/api/oracles", async () => ({ sweptAt: sentinel.status.oracleSweepAt, feeds: sentinel.oracles }));

app.get("/api/contracts", async () => ({ contracts: store.watched(), stats: store.eventStats() }));
app.post<{ Body: { address?: string; label?: string } }>("/api/contracts", async (req, reply) => {
  const a = req.body?.address;
  if (!a || !isAddress(a, { strict: false })) return reply.code(400).send({ error: "expected { address }" });
  sentinel.watch(a, req.body.label?.slice(0, 64));
  return { ok: true, watched: store.watched().length };
});

app.get<{ Querystring: { address?: string; limit?: string } }>("/api/events", async (req) => ({
  events: store.events({ address: req.query.address, limit: req.query.limit ? Number(req.query.limit) : 100 }),
}));

app.get<{ Querystring: { limit?: string } }>("/api/alerts", async (req) => ({ alerts: store.alerts(req.query.limit ? Number(req.query.limit) : 100) }));
app.get<{ Params: { id: string } }>("/api/alerts/:id", async (req, reply) => store.alert(req.params.id) ?? reply.code(404).send({ error: "not found" }));

app.get("/api/policies", async () => ({
  policies: sentinel.policies.map((p) => ({
    name: p.compiled.policy.name,
    policyId: p.compiled.policyId,
    version: p.version,
    contentHash: p.compiled.contentHash,
    dryRun: p.compiled.policy.dry_run,
    rules: p.compiled.policy.rules,
    contracts: p.compiled.policy.contracts,
    source: p.source,
    history: store.policyHistory(p.compiled.policyId),
  })),
  registry: process.env.SENTINEL_POLICY_REGISTRY ?? null,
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
  if (process.env.SENTINEL_ADMIN_TOKEN && req.headers.authorization !== `Bearer ${process.env.SENTINEL_ADMIN_TOKEN}`)
    return reply.code(401).send({ error: "admin token required" });
  try {
    const { compiled, version } = sentinel.upsertPolicy(req.body?.source ?? "");
    return { ok: true, policyId: compiled.policyId, version, contentHash: compiled.contentHash };
  } catch (e) {
    return fail(reply, e);
  }
});

// Server-sent events: alerts, indexed events, status. One-way, survives proxies.
app.get("/api/stream", (req, reply) => {
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  const send = (type: string) => (data: unknown) => reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const handlers = { alert: send("alert"), event: send("event"), status: send("status"), oracles: send("oracles") };
  for (const [k, h] of Object.entries(handlers)) sentinel.on(k, h);
  const ping = setInterval(() => reply.raw.write(": ping\n\n"), 20_000);
  req.raw.on("close", () => {
    clearInterval(ping);
    for (const [k, h] of Object.entries(handlers)) sentinel.off(k, h);
  });
});

const dist = resolve("web/dist");
if (existsSync(dist)) {
  await app.register(fastifyStatic, { root: dist, wildcard: false });
  app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api/") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html")));
}

const port = Number(process.env.PORT || 8787);
await app.listen({ port, host: process.env.HOST || "0.0.0.0" });
if (process.env.SENTINEL_INDEXER !== "0") sentinel.start();
app.log.info(`Sentinel on :${port}, chain ${rpc.config.chainId}, ${store.watched().length} contracts watched, ${sentinel.policies.length} policies`);

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { sentinel.stop(); app.close().then(() => process.exit(0)); });
void join;
