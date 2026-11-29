// The chain seam. Every JSON-RPC call in Shadowfork goes through this file.
//
//  - Rotates across QIE's public RPCs (rpc1..rpc5) on failure, with per-endpoint health.
//  - Times out and retries only on transport errors, never on a JSON-RPC error.
//  - SHADOWFORK_MODE=record writes every response to fixtures/rpc/, SHADOWFORK_MODE=fixture
//    replays them with no network. "auto" (default) is live with fixture fallback.
//  - A method the node does not expose (-32601) is remembered, so callers can report
//    "unsupported" honestly instead of retrying forever.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chainConfig, type ChainConfig } from "./chain.ts";

export type Mode = "live" | "auto" | "fixture" | "record";

export class RpcError extends Error {
  constructor(
    message: string,
    public code: number,
    public data?: unknown,
    public endpoint?: string,
  ) {
    super(message);
  }
}

export interface EndpointHealth {
  url: string;
  ok: number;
  failed: number;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastOkAt: number | null;
}

const FIXTURE_DIR = process.env.SHADOWFORK_FIXTURES || join(process.cwd(), "fixtures", "rpc");

function fixtureKey(chainId: number, method: string, params: unknown[]): string {
  const h = createHash("sha256").update(JSON.stringify([chainId, method, params])).digest("hex").slice(0, 24);
  return `${method}-${h}.json`;
}

export class QieRpc {
  readonly config: ChainConfig;
  readonly mode: Mode;
  readonly health: EndpointHealth[];
  readonly unsupported = new Set<string>();
  private cursor = 0;
  private id = 0;
  /** Which path the last call took, for the UI's "live / replayed" badge. */
  lastSource: "live" | "fixture" = "live";
  timeoutMs: number;

  constructor(config: ChainConfig = chainConfig(), mode: Mode = (process.env.SHADOWFORK_MODE as Mode) || "auto") {
    this.config = config;
    this.mode = mode;
    this.timeoutMs = Number(process.env.SHADOWFORK_RPC_TIMEOUT_MS || 15_000);
    this.health = config.rpcUrls.map((url) => ({
      url,
      ok: 0,
      failed: 0,
      lastLatencyMs: null,
      lastError: null,
      lastOkAt: null,
    }));
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const key = fixtureKey(this.config.chainId, method, params);
    if (this.mode === "fixture") return this.fromFixture<T>(key, method);

    try {
      const result = await this.live<T>(method, params);
      if (this.mode === "record") {
        mkdirSync(FIXTURE_DIR, { recursive: true });
        writeFileSync(join(FIXTURE_DIR, key), JSON.stringify({ method, params, result }));
      }
      this.lastSource = "live";
      return result;
    } catch (err) {
      // A JSON-RPC error is an answer, not an outage: never mask it with a fixture.
      if (err instanceof RpcError && err.code !== -1) throw err;
      if (this.mode === "auto" && existsSync(join(FIXTURE_DIR, key))) return this.fromFixture<T>(key, method);
      throw err;
    }
  }

  private fromFixture<T>(key: string, method: string): T {
    const p = join(FIXTURE_DIR, key);
    if (!existsSync(p)) throw new RpcError(`no recorded fixture for ${method}`, -1);
    this.lastSource = "fixture";
    return JSON.parse(readFileSync(p, "utf8")).result as T;
  }

  private async live<T>(method: string, params: unknown[]): Promise<T> {
    const n = this.health.length;
    let lastErr: unknown;
    for (let attempt = 0; attempt < Math.min(n, 3); attempt++) {
      const ep = this.health[(this.cursor + attempt) % n];
      const started = Date.now();
      try {
        const res = await fetch(ep.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new RpcError(`HTTP ${res.status} from ${ep.url}`, -1, undefined, ep.url);
        const body = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
        ep.lastLatencyMs = Date.now() - started;
        if (body.error) {
          // The endpoint is healthy; the request was refused.
          ep.ok++;
          ep.lastOkAt = Date.now();
          if (body.error.code === -32601) this.unsupported.add(method);
          throw new RpcError(body.error.message, body.error.code, body.error.data, ep.url);
        }
        ep.ok++;
        ep.lastOkAt = Date.now();
        ep.lastError = null;
        this.cursor = (this.cursor + attempt) % n; // stick with what works
        return body.result as T;
      } catch (err) {
        if (err instanceof RpcError && err.code !== -1) throw err;
        ep.failed++;
        ep.lastError = err instanceof Error ? err.message : String(err);
        lastErr = err;
      }
    }
    this.cursor = (this.cursor + 1) % n;
    throw lastErr instanceof RpcError ? lastErr : new RpcError(String((lastErr as Error)?.message ?? lastErr), -1);
  }

  /** JSON-RPC batch (QIE nodes accept arrays). Falls back to parallel single calls on failure or in fixture mode. */
  async batch<T = unknown>(calls: [string, unknown[]][]): Promise<T[]> {
    if (this.mode === "fixture" || this.mode === "record" || calls.length === 1) return Promise.all(calls.map(([m, p]) => this.call<T>(m, p)));
    const ep = this.health[this.cursor % this.health.length];
    try {
      const body = calls.map(([method, params], i) => ({ jsonrpc: "2.0", id: i, method, params }));
      const t = Date.now();
      const res = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
      const arr = (await res.json()) as { id: number; result?: T; error?: { code: number; message: string } }[];
      ep.lastLatencyMs = Date.now() - t;
      ep.ok++;
      const byId = new Map(arr.map((r) => [r.id, r]));
      return calls.map((c, i) => {
        const r = byId.get(i);
        if (!r || r.error) throw new RpcError(r?.error?.message ?? "missing batch result", r?.error?.code ?? -1, undefined, ep.url);
        return r.result as T;
      });
    } catch {
      return Promise.all(calls.map(([m, p]) => this.call<T>(m, p)));
    }
  }

  // ── Typed helpers ─────────────────────────────────────────────────────────

  async blockNumber(): Promise<number> {
    return Number(await this.call<string>("eth_blockNumber"));
  }

  getBlock(n: number | "latest", full = false) {
    return this.call<RawBlock | null>("eth_getBlockByNumber", [typeof n === "number" ? toHex(n) : n, full]);
  }

  getTransaction(hash: string) {
    return this.call<RawTx | null>("eth_getTransactionByHash", [hash]);
  }

  getReceipt(hash: string) {
    return this.call<RawReceipt | null>("eth_getTransactionReceipt", [hash]);
  }

  getCode(address: string, block: BlockTag = "latest") {
    return this.call<string>("eth_getCode", [address, tag(block)]);
  }

  getStorageAt(address: string, slot: string, block: BlockTag = "latest") {
    return this.call<string>("eth_getStorageAt", [address, slot, tag(block)]);
  }

  getBalance(address: string, block: BlockTag = "latest") {
    return this.call<string>("eth_getBalance", [address, tag(block)]).then(BigInt);
  }

  ethCall(to: string, data: string, block: BlockTag = "latest", from?: string) {
    return this.call<string>("eth_call", [{ to, data, ...(from ? { from } : {}) }, tag(block)]);
  }

  /** Pages through the node's 10k-block cap. */
  async getLogs(filter: { address?: string | string[]; topics?: (string | string[] | null)[]; fromBlock: number; toBlock: number }) {
    const out: RawLog[] = [];
    const step = this.config.maxLogRange;
    for (let from = filter.fromBlock; from <= filter.toBlock; from += step) {
      const to = Math.min(from + step - 1, filter.toBlock);
      const logs = await this.call<RawLog[]>("eth_getLogs", [
        { address: filter.address, topics: filter.topics, fromBlock: toHex(from), toBlock: toHex(to) },
      ]);
      out.push(...logs);
    }
    return out;
  }

  traceCall(hash: string) {
    return this.call<CallFrame>("debug_traceTransaction", [hash, { tracer: "callTracer", tracerConfig: JSON.stringify({ withLog: true }) }]);
  }

  tracePrestateDiff(hash: string) {
    return this.call<{ pre: Record<string, AccountState>; post: Record<string, AccountState> }>("debug_traceTransaction", [
      hash,
      // QIE (Ethermint) wants tracerConfig as a JSON *string*; an object is rejected with -32602.
      { tracer: "prestateTracer", tracerConfig: JSON.stringify({ diffMode: true }) },
    ]);
  }
}

export type BlockTag = number | "latest";
const tag = (b: BlockTag) => (typeof b === "number" ? toHex(b) : b);
export const toHex = (n: number | bigint) => "0x" + n.toString(16);

export interface RawBlock {
  number: string;
  hash: string;
  timestamp: string;
  transactions: string[] | RawTx[];
  gasUsed: string;
  gasLimit: string;
  baseFeePerGas?: string;
}
export interface RawTx {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: string;
  gas: string;
  gasPrice?: string;
  nonce: string;
  blockNumber: string | null;
}
export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  blockHash: string;
}
export interface RawReceipt {
  status: string;
  gasUsed: string;
  effectiveGasPrice?: string;
  logs: RawLog[];
  contractAddress: string | null;
  from: string;
  to: string | null;
  blockNumber: string;
}
export interface CallFrame {
  type: string;
  from: string;
  to?: string;
  value?: string;
  gas?: string;
  gasUsed?: string;
  input: string;
  output?: string;
  error?: string;
  revertReason?: string;
  calls?: CallFrame[];
  logs?: { address: string; topics: string[]; data: string }[];
}
export interface AccountState {
  balance?: string;
  nonce?: number;
  code?: string;
  storage?: Record<string, string>;
}

let shared: QieRpc | null = null;
export function rpc(): QieRpc {
  return (shared ??= new QieRpc());
}
