// A lazily-forked view of QIE state.
//
// Base layer:  QIE archive state at a pinned block, fetched on first touch over JSON-RPC
//              (eth_getBalance / eth_getTransactionCount / eth_getCode / eth_getStorageAt)
//              and cached for the life of the fork.
// Overlay:     every write the EVM makes, journaled with checkpoint/commit/revert so nested
//              calls that revert roll back exactly.
//
// It also records, per transaction, the first value read for every account and slot
// (the "pre" state) so the tracer can produce a real prestate diff, which QIE's own node
// cannot (it ignores diffMode).

import { SimpleStateManager } from "@ethereumjs/statemanager";
import { Account, Address, bytesToHex, createAccount, createAddressFromString, hexToBytes, setLengthLeft, unpadBytes } from "@ethereumjs/util";
import { keccak256 } from "viem";
import type { QieRpc } from "../core/rpc.ts";

const EMPTY = new Uint8Array(0);
const toHex = (n: bigint | number) => "0x" + n.toString(16);

interface RemoteAccount {
  nonce: bigint;
  balance: bigint;
  code: Uint8Array;
  exists: boolean;
}

export interface ForkStats {
  accountFetches: number;
  storageFetches: number;
  rpcMs: number;
  prefetched?: number;
}

export interface PreRecord {
  accounts: Map<string, { balance: bigint; nonce: bigint; code: Uint8Array } | null>;
  storage: Map<string, Map<string, Uint8Array>>; // address -> slot -> value
}

/** Base-layer state is immutable per block, so every fork at the same block shares one cache. */
const BLOCK_CACHE = new Map<string, { accounts: Map<string, Promise<RemoteAccount>>; storage: Map<string, Promise<Uint8Array>> }>();
function blockCache(chainId: number, block: number) {
  const k = `${chainId}:${block}`;
  let c = BLOCK_CACHE.get(k);
  if (!c) {
    c = { accounts: new Map(), storage: new Map() };
    BLOCK_CACHE.set(k, c);
    while (BLOCK_CACHE.size > 32) BLOCK_CACHE.delete(BLOCK_CACHE.keys().next().value!);
  }
  return c;
}

/**
 * Learned prefetch: for each (contract, selector) the accounts and slots a previous run read.
 * Before executing, they are fetched in one JSON-RPC batch instead of one round trip per first read.
 */
const HINTS = new Map<string, { accounts: Set<string>; slots: Set<string> }>();
export function hintKey(to: string | undefined, data: string | undefined) {
  return `${(to ?? "create").toLowerCase()}:${(data ?? "0x").slice(0, 10)}`;
}
export function learnHints(key: string, pre: PreRecord) {
  const h = HINTS.get(key) ?? { accounts: new Set<string>(), slots: new Set<string>() };
  for (const a of pre.accounts.keys()) h.accounts.add(a);
  for (const [a, m] of pre.storage) for (const slot of m.keys()) h.slots.add(`${a}|${slot}`);
  HINTS.set(key, h);
}
export function hintsFor(key: string) {
  return HINTS.get(key);
}

export class ForkStateManager extends SimpleStateManager {
  readonly stats: ForkStats = { accountFetches: 0, storageFetches: 0, rpcMs: 0 };
  private remoteAccounts = new Map<string, Promise<RemoteAccount>>();
  private remoteStorage = new Map<string, Promise<Uint8Array>>();
  private recording: PreRecord | null = null;

  constructor(
    readonly rpc: QieRpc,
    /** State is read as of the END of this block. */
    readonly blockNumber: number,
  ) {
    super();
    const c = blockCache(rpc.config.chainId, blockNumber);
    this.remoteAccounts = c.accounts;
    this.remoteStorage = c.storage;
  }

  /** Fetch many accounts and slots in a few JSON-RPC batches (the learned prefetch). */
  async prefetch(accounts: Iterable<string>, slots: Iterable<string>) {
    const tag = toHex(this.blockNumber);
    const acc = [...accounts].filter((a) => !this.remoteAccounts.has(a));
    const sl = [...slots].filter((k) => !this.remoteStorage.has(k.replace("|", "_")));
    if (!acc.length && !sl.length) return 0;
    const calls: [string, unknown[]][] = [];
    for (const a of acc) calls.push(["eth_getBalance", [a, tag]], ["eth_getTransactionCount", [a, tag]], ["eth_getCode", [a, tag]]);
    for (const k of sl) {
      const [a, slot] = k.split("|");
      calls.push(["eth_getStorageAt", [a, slot, tag]]);
    }
    const t = Date.now();
    const out: string[] = [];
    for (let i = 0; i < calls.length; i += 60) out.push(...(await this.rpc.batch<string>(calls.slice(i, i + 60))));
    this.stats.rpcMs += Date.now() - t;
    let j = 0;
    for (const a of acc) {
      const [bal, nonce, code] = [out[j++], out[j++], out[j++]];
      const c = code && code !== "0x" ? hexToBytes(code as `0x${string}`) : EMPTY;
      const balance = BigInt(bal);
      const n = BigInt(nonce);
      this.remoteAccounts.set(a, Promise.resolve({ balance, nonce: n, code: c, exists: balance !== 0n || n !== 0n || c.length > 0 }));
    }
    for (const k of sl) {
      const b = unpadBytes(hexToBytes(out[j++] as `0x${string}`));
      this.remoteStorage.set(k.replace("|", "_"), Promise.resolve(b.length === 1 && b[0] === 0 ? EMPTY : b));
    }
    this.stats.prefetched = (this.stats.prefetched ?? 0) + acc.length + sl.length;
    return acc.length + sl.length;
  }

  // ── remote base layer ──

  private remoteAccount(addr: string): Promise<RemoteAccount> {
    let p = this.remoteAccounts.get(addr);
    if (!p) {
      p = (async () => {
        const t = Date.now();
        const tag = toHex(this.blockNumber);
        const [bal, nonce, code] = await this.rpc.batch<string>([
          ["eth_getBalance", [addr, tag]],
          ["eth_getTransactionCount", [addr, tag]],
          ["eth_getCode", [addr, tag]],
        ]);
        this.stats.accountFetches++;
        this.stats.rpcMs += Date.now() - t;
        const c = code && code !== "0x" ? hexToBytes(code as `0x${string}`) : EMPTY;
        const balance = BigInt(bal);
        const n = BigInt(nonce);
        return { balance, nonce: n, code: c, exists: balance !== 0n || n !== 0n || c.length > 0 };
      })();
      this.remoteAccounts.set(addr, p);
    }
    return p;
  }

  private remoteSlot(addr: string, slotHex: string): Promise<Uint8Array> {
    const k = `${addr}_${slotHex}`;
    let p = this.remoteStorage.get(k);
    if (!p) {
      p = (async () => {
        const t = Date.now();
        const v = await this.rpc.call<string>("eth_getStorageAt", [addr, slotHex, toHex(this.blockNumber)]);
        this.stats.storageFetches++;
        this.stats.rpcMs += Date.now() - t;
        const b = unpadBytes(hexToBytes(v as `0x${string}`));
        return b.length === 1 && b[0] === 0 ? EMPTY : b;
      })();
      this.remoteStorage.set(k, p);
    }
    return p;
  }

  /** Seed the base layer from a node prestate (debug_traceTransaction prestateTracer): one call instead of dozens. */
  seed(pre: Record<string, { balance?: string; nonce?: number; code?: string; storage?: Record<string, string> }>) {
    // A transaction's pre-state includes earlier transactions of its block: keep it out of the shared block cache.
    this.remoteAccounts = new Map(this.remoteAccounts);
    this.remoteStorage = new Map(this.remoteStorage);
    for (const [a, v] of Object.entries(pre)) {
      const addr = a.toLowerCase();
      const code = v.code && v.code !== "0x" ? hexToBytes(v.code as `0x${string}`) : EMPTY;
      const balance = BigInt(v.balance ?? "0x0");
      const nonce = BigInt(v.nonce ?? 0);
      if (!this.remoteAccounts.has(addr)) this.remoteAccounts.set(addr, Promise.resolve({ balance, nonce, code, exists: balance !== 0n || nonce !== 0n || code.length > 0 }));
      for (const [k, val] of Object.entries(v.storage ?? {})) {
        const slot = "0x" + BigInt(k).toString(16).padStart(64, "0");
        const b = unpadBytes(hexToBytes(val as `0x${string}`));
        const key = `${addr}_${slot}`;
        if (!this.remoteStorage.has(key)) this.remoteStorage.set(key, Promise.resolve(b.length === 1 && b[0] === 0 ? EMPTY : b));
      }
    }
  }

  // ── StateManagerInterface overrides: overlay first, then remote ──

  override async getAccount(address: Address): Promise<Account | undefined> {
    const key = address.toString();
    const top = this.topAccountStack();
    let acct: Account | undefined;
    if (top.has(key)) acct = top.get(key);
    else {
      const r = await this.remoteAccount(key);
      acct = r.exists ? createAccount({ nonce: r.nonce, balance: r.balance, codeHash: r.code.length ? hexToBytes(keccak256(r.code)) : undefined }) : undefined;
      // Seed every stack level so later checkpoints/reverts see the same base value.
      for (const m of this.accountStack) if (!m.has(key)) m.set(key, acct);
      if (r.code.length) for (const m of this.codeStack) if (!m.has(key)) m.set(key, r.code);
    }
    this.recordAccount(key, acct, address);
    return acct;
  }

  override async getCode(address: Address): Promise<Uint8Array> {
    const key = address.toString();
    const top = this.topCodeStack();
    if (top.has(key)) return top.get(key)!;
    // An account that is known locally but has no code entry has no code.
    if (this.topAccountStack().has(key)) {
      const r = this.remoteAccounts.has(key) ? await this.remoteAccount(key) : null;
      return r?.code ?? EMPTY;
    }
    const r = await this.remoteAccount(key);
    return r.code;
  }

  override async getStorage(address: Address, key: Uint8Array): Promise<Uint8Array> {
    const addr = address.toString();
    const slot = bytesToHex(setLengthLeft(key, 32));
    const k = `${addr}_${bytesToHex(key)}`;
    const top = this.topStorageStack();
    let v: Uint8Array;
    if (top.has(k)) v = top.get(k)!;
    else if (top.has(`${addr}_cleared`)) v = EMPTY;
    else v = await this.remoteSlot(addr, slot);
    this.recordSlot(addr, slot, v);
    return v;
  }

  override async putStorage(address: Address, key: Uint8Array, value: Uint8Array): Promise<void> {
    // Make sure the pre-value is captured before the first write in this tx.
    if (this.recording) await this.getStorage(address, key);
    return super.putStorage(address, key, value);
  }

  override async clearStorage(address: Address): Promise<void> {
    await super.clearStorage(address);
    this.topStorageStack().set(`${address.toString()}_cleared`, EMPTY);
  }

  override shallowCopy(): ForkStateManager {
    const copy = new ForkStateManager(this.rpc, this.blockNumber);
    copy.remoteAccounts = this.remoteAccounts;
    copy.remoteStorage = this.remoteStorage;
    copy.accountStack = [new Map(this.topAccountStack())];
    copy.codeStack = [new Map(this.topCodeStack())];
    copy.storageStack = [new Map(this.topStorageStack())];
    return copy;
  }

  // ── pre-state recording (one transaction at a time) ──

  startRecording() {
    this.recording = { accounts: new Map(), storage: new Map() };
  }
  stopRecording(): PreRecord {
    const r = this.recording ?? { accounts: new Map(), storage: new Map() };
    this.recording = null;
    return r;
  }
  private recordAccount(addr: string, acct: Account | undefined, address: Address) {
    if (!this.recording || this.recording.accounts.has(addr)) return;
    // Code is resolved lazily by the tracer from the overlay at pre time.
    this.recording.accounts.set(addr, acct ? { balance: acct.balance, nonce: acct.nonce, code: this.topCodeStack().get(addr as `0x${string}`) ?? EMPTY } : null);
    void address;
  }
  private recordSlot(addr: string, slot: string, v: Uint8Array) {
    if (!this.recording) return;
    let m = this.recording.storage.get(addr);
    if (!m) this.recording.storage.set(addr, (m = new Map()));
    if (!m.has(slot)) m.set(slot, v);
  }

  /** Current (overlay) value of a slot, for post-state. */
  async currentSlot(addr: string, slot: string): Promise<Uint8Array> {
    const saved = this.recording;
    this.recording = null;
    try {
      return await this.getStorage(createAddressFromString(addr), hexToBytes(slot as `0x${string}`));
    } finally {
      this.recording = saved;
    }
  }
}
