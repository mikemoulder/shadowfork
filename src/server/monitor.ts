// The runtime: indexer + policy evaluation + oracle sweeps. One loop, checkpointed.
//
// Indexer design, shaped by what QIE's RPC does (recon/spike-log.md):
//  - Poll, because there is no WebSocket endpoint.
//  - Page eth_getLogs in <= 10,000 block windows, because the node rejects wider ranges.
//  - No reorg handling, because CometBFT blocks are final when produced.
//  - Events are keyed chainId:block:logIndex, so a restart or a re-scan never duplicates.

import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress } from "viem";
import { labelFor, setLabel } from "../core/abi.ts";
import { evaluateEvent, evaluateOracles, LiquidityWindow, type ChainEvent } from "../core/engine.ts";
import { allFeeds, usdPrice } from "../core/oracle.ts";
import { parsePolicy, type CompiledPolicy } from "../core/policy.ts";
import type { QieRpc } from "../core/rpc.ts";
import { decodeLog } from "../core/trace.ts";
import { tokenMeta } from "../core/tokens.ts";
import type { Alert, OracleStatus } from "../core/types.ts";
import { runActions } from "./actions.ts";
import type { Store } from "./store.ts";

export interface RuntimeStatus {
  head: number | null;
  indexedTo: number | null;
  lagBlocks: number | null;
  lastTickAt: number | null;
  lastError: string | null;
  eventsIndexed: number;
  alertsRaised: number;
  oracleSweepAt: number | null;
  running: boolean;
}

export class Monitor extends EventEmitter {
  policies: { compiled: CompiledPolicy; version: number; source: string }[] = [];
  oracles: OracleStatus[] = [];
  liq = new LiquidityWindow();
  status: RuntimeStatus = { head: null, indexedTo: null, lagBlocks: null, lastTickAt: null, lastError: null, eventsIndexed: 0, alertsRaised: 0, oracleSweepAt: null, running: false };
  private timer: NodeJS.Timeout | null = null;
  private oracleTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  private blockTs = new Map<number, number>();
  private priceCache = new Map<string, { at: number; q: { price: number; updatedAt: number } | null }>();
  readonly backfillBlocks = Number(process.env.SHADOWFORK_BACKFILL_BLOCKS || 20_000);

  constructor(public rpc: QieRpc, public store: Store) {
    super();
    this.setMaxListeners(100);
  }

  // ── Policies ──
  loadPolicyDir(dir: string) {
    for (const f of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) this.upsertPolicy(readFileSync(join(dir, f), "utf8"));
  }
  upsertPolicy(source: string) {
    const compiled = parsePolicy(source);
    const version = this.store.savePolicy({ policyId: compiled.policyId, name: compiled.policy.name, contentHash: compiled.contentHash, source });
    this.policies = this.policies.filter((p) => p.compiled.policyId !== compiled.policyId);
    this.policies.push({ compiled, version, source });
    // Every contract a policy scopes is watched.
    for (const c of compiled.policy.contracts) if (!this.store.watched().some((w) => w.address === c.toLowerCase())) this.watch(c);
    return { compiled, version };
  }

  watch(address: string, label?: string, kind?: string) {
    const a = getAddress(address);
    const from = Math.max(0, (this.status.head ?? 0) - this.backfillBlocks);
    this.store.watch(a, label ?? null, kind ?? null, from);
    if (label) setLabel(a, label);
    // A newly watched contract gets its own backfill cursor.
    if (this.store.checkpoint(`addr:${a.toLowerCase()}`) === undefined && this.status.head) this.store.setCheckpoint(`addr:${a.toLowerCase()}`, from);
  }

  /** Name watched contracts from chain (symbol()) or the static label table. */
  async resolveLabels() {
    for (const w of this.store.watched()) {
      if (w.label) { setLabel(w.address, w.label); continue; }
      const known = labelFor(w.address);
      const label = known ?? (await tokenMeta(this.rpc, w.address).catch(() => undefined))?.symbol;
      if (label) this.store.watch(w.address, label, null, w.from_block);
    }
  }

  // ── Loop ──
  start(intervalMs = Number(process.env.SHADOWFORK_POLL_MS || 4000)) {
    this.status.running = true;
    void this.resolveLabels();
    const loop = async () => {
      await this.tick();
      if (this.status.running) this.timer = setTimeout(loop, intervalMs);
    };
    void loop();
    const sweep = async () => {
      await this.sweepOracles();
      if (this.status.running) this.oracleTimer = setTimeout(sweep, Number(process.env.SHADOWFORK_ORACLE_MS || 120_000));
    };
    void sweep();
  }
  stop() {
    this.status.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.oracleTimer) clearTimeout(this.oracleTimer);
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const head = await this.rpc.blockNumber();
      this.status.head = head;
      const watched = this.store.watched();
      // Group contracts by cursor so caught-up contracts share one getLogs call.
      const cursors = new Map<number, string[]>();
      for (const w of watched) {
        const key = `addr:${w.address}`;
        let cp = this.store.checkpoint(key);
        if (cp === undefined) {
          cp = Math.max(0, head - this.backfillBlocks);
          this.store.setCheckpoint(key, cp);
          this.store.watch(w.address, null, null, cp);
          this.store.db.prepare("UPDATE watched SET from_block=? WHERE address=?").run(cp, w.address);
        }
        if (cp >= head) continue;
        (cursors.get(cp) ?? cursors.set(cp, []).get(cp)!).push(w.address);
      }
      let minIndexed = head;
      for (const [cp, addrs] of [...cursors.entries()].sort((a, b) => a[0] - b[0])) {
        // At most 3 windows per tick per group, so a big backfill does not starve the live edge.
        const to = Math.min(head, cp + this.rpc.config.maxLogRange * 3);
        const logs = await this.rpc.getLogs({ address: addrs, fromBlock: cp + 1, toBlock: to });
        logs.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
        for (const l of logs) await this.ingest(l);
        for (const a of addrs) this.store.setCheckpoint(`addr:${a}`, to);
        minIndexed = Math.min(minIndexed, to);
      }
      this.status.indexedTo = cursors.size ? minIndexed : head;
      this.status.lagBlocks = head - this.status.indexedTo;
      this.status.lastError = null;
    } catch (e) {
      this.status.lastError = (e as Error).message;
    } finally {
      this.status.lastTickAt = Date.now();
      this.ticking = false;
      this.emit("status", this.status);
    }
  }

  private async timestampOf(block: number) {
    let t = this.blockTs.get(block);
    if (t === undefined) {
      const b = await this.rpc.getBlock(block);
      t = b ? Number(b.timestamp) : Math.floor(Date.now() / 1000);
      this.blockTs.set(block, t);
      if (this.blockTs.size > 5000) this.blockTs.delete(this.blockTs.keys().next().value!);
    }
    return t;
  }

  private async ingest(l: { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string }) {
    const block = Number(l.blockNumber);
    const d = decodeLog(l, Number(l.logIndex));
    const ev: ChainEvent = { ...d, block, timestamp: await this.timestampOf(block), txHash: l.transactionHash };
    const fresh = this.store.insertEvent(this.rpc.config.chainId, ev);
    if (!fresh) return;
    this.status.eventsIndexed++;
    this.emit("event", ev);
    for (const p of this.policies) {
      const drafts = await evaluateEvent(ev, p.compiled, p.version, this.liq, {
        now: Math.floor(Date.now() / 1000),
        price: (s) => this.price(s),
        tokenDecimals: async (t) => (await tokenMeta(this.rpc, t)).decimals,
        tokenSymbol: async (t) => (await tokenMeta(this.rpc, t)).symbol,
      });
      for (const draft of drafts) await this.raise(draft, p);
    }
  }

  private async price(symbol: string) {
    const c = this.priceCache.get(symbol);
    if (c && Date.now() - c.at < 60_000) return c.q;
    const q = await usdPrice(this.rpc, symbol).catch(() => null);
    this.priceCache.set(symbol, { at: Date.now(), q });
    return q;
  }

  private async raise(draft: Omit<Alert, "id" | "createdAt" | "actions">, p: { compiled: CompiledPolicy; version: number }) {
    const alert: Alert = { ...draft, id: "A-" + randomBytes(8).toString("hex"), createdAt: Date.now(), actions: [] };
    if (!this.store.insertAlert(alert)) return; // duplicate
    this.status.alertsRaised++;
    const rule = p.compiled.policy.rules.find((r) => r.id === draft.ruleId);
    alert.actions = await runActions(alert, rule?.actions ?? ["alert"], { dryRun: p.compiled.policy.dry_run, chain: this.rpc.config });
    this.store.updateAlert(alert);
    this.emit("alert", alert);
  }

  async sweepOracles() {
    try {
      this.oracles = await allFeeds(this.rpc);
      this.status.oracleSweepAt = Date.now();
      const head = this.status.head ?? (await this.rpc.blockNumber());
      for (const p of this.policies) for (const d of evaluateOracles(this.oracles, p.compiled, p.version, Math.floor(Date.now() / 1000), head)) await this.raise(d, p);
      this.emit("oracles", this.oracles);
    } catch (e) {
      this.status.lastError = `oracle sweep: ${(e as Error).message}`;
    }
  }
}
