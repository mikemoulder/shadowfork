// Persistence: SQLite via node:sqlite (no native build step). One file, one process.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Alert } from "../core/types.ts";
import type { ChainEvent } from "../core/engine.ts";

export class Store {
  db: DatabaseSync;
  constructor(path = process.env.SHADOWFORK_DB || "data/shadowfork.db") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS watched (
        address TEXT PRIMARY KEY, label TEXT, kind TEXT, added_at INTEGER NOT NULL, from_block INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,                -- chainId:block:logIndex. unique, so restarts never duplicate
        address TEXT NOT NULL, block INTEGER NOT NULL, ts INTEGER NOT NULL, tx TEXT NOT NULL, log_index INTEGER NOT NULL,
        event TEXT, args TEXT
      );
      CREATE INDEX IF NOT EXISTS events_addr_block ON events(address, block DESC);
      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY, dedupe_key TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, severity TEXT NOT NULL,
        contract TEXT, block INTEGER, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS alerts_created ON alerts(created_at DESC);
      CREATE TABLE IF NOT EXISTS checkpoints (key TEXT PRIMARY KEY, block INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS policies (
        policy_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, content_hash TEXT NOT NULL,
        source TEXT NOT NULL, created_at INTEGER NOT NULL, anchor_tx TEXT, active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (policy_id, version)
      );
    `);
  }

  // ── watched contracts ──
  watch(address: string, label: string | null, kind: string | null, fromBlock: number) {
    this.db
      .prepare("INSERT INTO watched(address,label,kind,added_at,from_block) VALUES (?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET label=COALESCE(excluded.label,label), kind=COALESCE(excluded.kind,kind)")
      .run(address.toLowerCase(), label, kind, Date.now(), fromBlock);
  }
  unwatch(address: string) {
    this.db.prepare("DELETE FROM watched WHERE address=?").run(address.toLowerCase());
  }
  watched(): { address: string; label: string | null; kind: string | null; added_at: number; from_block: number }[] {
    return this.db.prepare("SELECT * FROM watched ORDER BY added_at").all() as never;
  }

  // ── events ──
  insertEvent(chainId: number, e: ChainEvent): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO events(id,address,block,ts,tx,log_index,event,args) VALUES (?,?,?,?,?,?,?,?)")
      .run(`${chainId}:${e.block}:${e.logIndex}`, e.address.toLowerCase(), e.block, e.timestamp, e.txHash, e.logIndex, e.event ?? null, JSON.stringify(e.args ?? { topic0: e.topic0 }));
    return r.changes > 0;
  }
  events(opts: { address?: string; limit?: number } = {}) {
    const limit = Math.min(opts.limit ?? 100, 500);
    const rows = (opts.address
      ? this.db.prepare("SELECT * FROM events WHERE address=? ORDER BY block DESC, log_index DESC LIMIT ?").all(opts.address.toLowerCase(), limit)
      : this.db.prepare("SELECT * FROM events ORDER BY block DESC, log_index DESC LIMIT ?").all(limit)) as { args: string }[];
    return rows.map((r) => ({ ...r, args: JSON.parse(r.args) }));
  }
  eventStats() {
    return this.db.prepare("SELECT address, event, COUNT(*) n, MAX(block) last_block FROM events GROUP BY address, event ORDER BY n DESC").all();
  }

  // ── alerts ──
  /** Returns false when an alert with the same dedupe key already exists. */
  insertAlert(a: Alert): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO alerts(id,dedupe_key,created_at,severity,contract,block,body) VALUES (?,?,?,?,?,?,?)")
      .run(a.id, a.dedupeKey, a.createdAt, a.severity, a.contract.toLowerCase(), a.block, JSON.stringify(a));
    return r.changes > 0;
  }
  updateAlert(a: Alert) {
    this.db.prepare("UPDATE alerts SET body=? WHERE id=?").run(JSON.stringify(a), a.id);
  }
  alerts(limit = 100): Alert[] {
    return (this.db.prepare("SELECT body FROM alerts ORDER BY created_at DESC LIMIT ?").all(Math.min(limit, 500)) as { body: string }[]).map((r) => JSON.parse(r.body));
  }
  alert(id: string): Alert | undefined {
    const r = this.db.prepare("SELECT body FROM alerts WHERE id=?").get(id) as { body: string } | undefined;
    return r ? JSON.parse(r.body) : undefined;
  }

  // ── checkpoints ──
  checkpoint(key: string): number | undefined {
    return (this.db.prepare("SELECT block FROM checkpoints WHERE key=?").get(key) as { block: number } | undefined)?.block;
  }
  setCheckpoint(key: string, block: number) {
    this.db.prepare("INSERT INTO checkpoints(key,block,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET block=excluded.block, updated_at=excluded.updated_at").run(key, block, Date.now());
  }

  // ── policies ──
  savePolicy(p: { policyId: string; name: string; contentHash: string; source: string }): number {
    const latest = this.db.prepare("SELECT version, content_hash FROM policies WHERE policy_id=? ORDER BY version DESC LIMIT 1").get(p.policyId) as { version: number; content_hash: string } | undefined;
    if (latest && latest.content_hash === p.contentHash) return latest.version; // unchanged: same version
    const version = (latest?.version ?? 0) + 1;
    this.db.prepare("UPDATE policies SET active=0 WHERE policy_id=?").run(p.policyId);
    this.db.prepare("INSERT INTO policies(policy_id,version,name,content_hash,source,created_at,active) VALUES (?,?,?,?,?,?,1)").run(p.policyId, version, p.name, p.contentHash, p.source, Date.now());
    return version;
  }
  setAnchor(policyId: string, version: number, tx: string) {
    this.db.prepare("UPDATE policies SET anchor_tx=? WHERE policy_id=? AND version=?").run(tx, policyId, version);
  }
  activePolicies(): { policy_id: string; version: number; name: string; content_hash: string; source: string; created_at: number; anchor_tx: string | null }[] {
    return this.db.prepare("SELECT * FROM policies WHERE active=1 ORDER BY name").all() as never;
  }
  policyHistory(policyId: string) {
    return this.db.prepare("SELECT policy_id, version, name, content_hash, created_at, anchor_tx, active FROM policies WHERE policy_id=? ORDER BY version DESC").all(policyId);
  }
}
