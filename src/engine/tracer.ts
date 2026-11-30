// Execution tracer built on EthereumJS EVM events. Produces geth-compatible output:
//   callTracer      nested frames with per-frame logs (withLog), reverted logs dropped
//   prestateTracer  touched accounts/slots before the tx, and a true diffMode (pre/post)
//   gas profile     gas per contract and per function selector, from opcode-level steps
//
// QIE's node exposes callTracer and prestateTracer only for mined transactions, ignores
// withLog and diffMode, and has no debug_traceCall. This tracer has none of those limits.

import type { EVM } from "@ethereumjs/evm";
import { bytesToHex } from "@ethereumjs/util";
import type { ForkStateManager, PreRecord } from "./state.ts";

export interface CallFrameOut {
  type: string;
  from: string;
  to?: string;
  value?: string;
  gas: string;
  gasUsed: string;
  input: string;
  output?: string;
  error?: string;
  revertReason?: string;
  /** The opcode the frame was executing when it failed (REVERT, INVALID, an out-of-gas op...). Not in geth's format. */
  failOp?: string;
  calls?: CallFrameOut[];
  logs?: { address: string; topics: string[]; data: string; position: string }[];
}

interface Live extends CallFrameOut {
  calls: CallFrameOut[];
  logs: NonNullable<CallFrameOut["logs"]>;
  _depth: number;
}

const CALL_OPS = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL", "CREATE", "CREATE2"]);
const hex = (n: bigint) => "0x" + n.toString(16);
const addrFromWord = (w: bigint) => "0x" + w.toString(16).padStart(40, "0").slice(-40);

function memSlice(mem: Uint8Array, off: bigint, len: bigint): string {
  const o = Number(off);
  const l = Number(len);
  if (l === 0) return "0x";
  const out = new Uint8Array(l);
  out.set(mem.subarray(o, Math.min(o + l, mem.length)));
  return bytesToHex(out);
}

export function decodeRevertReason(out: Uint8Array): string | undefined {
  const h = bytesToHex(out);
  if (h.startsWith("0x08c379a0") && h.length >= 138) {
    try {
      const len = Number(BigInt("0x" + h.slice(74, 138)));
      return Buffer.from(h.slice(138, 138 + len * 2), "hex").toString("utf8");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface GasProfile {
  byContract: Record<string, number>;
  bySelector: Record<string, number>;
  byOpcode: Record<string, number>;
  steps: number;
}

export class Tracer {
  private stack: Live[] = [];
  root: Live | null = null;
  private pending: { type: string; from: string; to?: string } | null = null;
  readonly profile: GasProfile = { byContract: {}, bySelector: {}, byOpcode: {}, steps: 0 };
  private lastStep: { depth: number; gasLeft: bigint; op: string; addr: string; sel: string } | null = null;
  private selectorAt = new Map<number, string>();
  private detach: (() => void) | null = null;
  /** Execution gas of the outermost frame (no intrinsic, before refund): what QIE's own tracer reports. */
  topExecGas = 0n;

  constructor(private opts: { withLog?: boolean; profile?: boolean } = {}) {}

  attach(evm: EVM) {
    const ev = evm.events!;
    const onStep = (s: any, resolve?: () => void) => {
      this.onStep(s);
      resolve?.();
    };
    const onBefore = (m: any, resolve?: () => void) => {
      this.onBefore(m);
      resolve?.();
    };
    const onAfter = (r: any, resolve?: () => void) => {
      this.onAfter(r);
      resolve?.();
    };
    ev.on("step", onStep);
    ev.on("beforeMessage", onBefore);
    ev.on("afterMessage", onAfter);
    this.detach = () => {
      ev.off("step", onStep);
      ev.off("beforeMessage", onBefore);
      ev.off("afterMessage", onAfter);
    };
  }
  release() {
    this.detach?.();
  }

  private lastOp = new Map<number, string>();
  private onStep(s: { opcode: { name: string }; stack: bigint[]; memory: Uint8Array; address: { toString(): string }; depth: number; gasLeft: bigint }) {
    const name = s.opcode.name;
    this.lastOp.set(s.depth, name);
    const st = s.stack;
    const top = (i: number) => st[st.length - 1 - i];
    const addr = s.address.toString();

    if (this.opts.profile) {
      // Gas of the previous step at the same depth = its gasLeft minus ours.
      const p = this.lastStep;
      if (p && p.depth === s.depth && p.gasLeft >= s.gasLeft && !CALL_OPS.has(p.op)) {
        const g = Number(p.gasLeft - s.gasLeft);
        this.profile.byContract[p.addr] = (this.profile.byContract[p.addr] ?? 0) + g;
        this.profile.bySelector[p.sel] = (this.profile.bySelector[p.sel] ?? 0) + g;
        this.profile.byOpcode[p.op] = (this.profile.byOpcode[p.op] ?? 0) + g;
      }
      this.profile.steps++;
      this.lastStep = { depth: s.depth, gasLeft: s.gasLeft, op: name, addr, sel: `${addr}:${this.selectorAt.get(s.depth) ?? "0x"}` };
    }

    if (CALL_OPS.has(name)) {
      this.pending = name.startsWith("CREATE") ? { type: name, from: addr } : { type: name, from: addr, to: addrFromWord(top(1)) };
    } else if (name.startsWith("LOG") && this.opts.withLog) {
      const n = Number(name.slice(3));
      const frame = this.stack[this.stack.length - 1];
      if (frame) {
        const topics = Array.from({ length: n }, (_, i) => "0x" + top(2 + i).toString(16).padStart(64, "0"));
        frame.logs.push({ address: addr, topics, data: memSlice(s.memory, top(0), top(1)), position: hex(BigInt(frame.calls.length)) });
      }
    }
  }

  private onBefore(m: { caller: { toString(): string }; to?: { toString(): string }; value: bigint; gasLimit: bigint; data: Uint8Array; depth: number; isCreate?: boolean; code?: unknown; delegatecall: boolean; isStatic: boolean; _codeAddress?: { toString(): string } }) {
    let type: string;
    let from: string;
    let to: string | undefined;
    if (m.depth === 0 || !this.pending) {
      type = m.to ? "CALL" : "CREATE";
      from = m.caller.toString();
      to = m.to?.toString();
    } else {
      type = this.pending.type;
      from = this.pending.from;
      to = this.pending.to ?? m.to?.toString();
    }
    this.pending = null;
    const input = m.data && m.data.length ? bytesToHex(m.data) : m.code instanceof Uint8Array ? bytesToHex(m.code) : "0x";
    this.selectorAt.set(m.depth, input.length >= 10 ? input.slice(0, 10) : "0x");
    const f: Live = {
      type,
      from,
      to,
      value: type === "STATICCALL" || type === "DELEGATECALL" ? undefined : hex(m.value),
      gas: hex(m.gasLimit),
      gasUsed: "0x0",
      input,
      calls: [],
      logs: [],
      _depth: m.depth,
    };
    if (this.stack.length === 0) this.root = f;
    else this.stack[this.stack.length - 1].calls.push(f);
    this.stack.push(f);
  }

  private onAfter(r: { createdAddress?: { toString(): string }; execResult: { executionGasUsed: bigint; returnValue: Uint8Array; exceptionError?: { error: string } } }) {
    const f = this.stack.pop();
    if (!f) return;
    const e = r.execResult;
    f.gasUsed = hex(e.executionGasUsed);
    if (r.createdAddress && !f.to) f.to = r.createdAddress.toString();
    f.output = e.returnValue?.length ? bytesToHex(e.returnValue) : "0x";
    if (this.stack.length === 0) this.topExecGas = e.executionGasUsed;
    if (e.exceptionError) {
      f.failOp = this.lastOp.get(f._depth);
      f.error = e.exceptionError.error === "revert" ? "execution reverted" : e.exceptionError.error;
      const reason = e.returnValue ? decodeRevertReason(e.returnValue) : undefined;
      if (reason) f.revertReason = reason;
      // geth drops logs of reverted frames
      dropLogs(f);
    }
  }

  /** geth-shaped output. Top frame gas fields are set by the caller from the tx result. */
  result(): CallFrameOut | null {
    if (!this.root) return null;
    return clean(this.root, !!this.opts.withLog);
  }
}

function dropLogs(f: Live | CallFrameOut) {
  (f as Live).logs = [];
  for (const c of f.calls ?? []) dropLogs(c);
}

function clean(f: CallFrameOut, withLog: boolean): CallFrameOut {
  const { _depth, ...rest } = f as Live;
  void _depth;
  const out: CallFrameOut = { ...rest };
  if (!out.calls?.length) delete out.calls;
  else out.calls = out.calls.map((c) => clean(c, withLog));
  if (!withLog || !out.logs?.length) delete out.logs;
  return out;
}

// ── prestate / diff ──

export interface AccountOut {
  balance?: string;
  nonce?: number;
  code?: string;
  storage?: Record<string, string>;
}

const word = (b: Uint8Array) => "0x" + bytesToHex(b).slice(2).padStart(64, "0");

export async function prestate(state: ForkStateManager, pre: PreRecord, diff: boolean, touched: Set<string>): Promise<Record<string, AccountOut> | { pre: Record<string, AccountOut>; post: Record<string, AccountOut> }> {
  const preOut: Record<string, AccountOut> = {};
  const postOut: Record<string, AccountOut> = {};
  const { createAddressFromString } = await import("@ethereumjs/util");
  const addrs = new Set([...pre.accounts.keys(), ...pre.storage.keys()].filter((a) => touched.size === 0 || touched.has(a)));
  for (const a of addrs) {
    const p = pre.accounts.get(a);
    const A = createAddressFromString(a);
    const preCode = p?.code?.length ? p.code : await state.getCode(A).catch(() => new Uint8Array());
    const po: AccountOut = { balance: hex(p?.balance ?? 0n), nonce: Number(p?.nonce ?? 0n) };
    if (preCode.length && !diff) po.code = bytesToHex(preCode);
    const slots = pre.storage.get(a);
    if (slots?.size) po.storage = Object.fromEntries([...slots].map(([k, v]) => [k, word(v)]));
    preOut[a] = po;
    if (diff) {
      const cur = await state.getAccount(A);
      const curCode = await state.getCode(A);
      const qo: AccountOut = {};
      if ((cur?.balance ?? 0n) !== (p?.balance ?? 0n)) qo.balance = hex(cur?.balance ?? 0n);
      if ((cur?.nonce ?? 0n) !== (p?.nonce ?? 0n)) qo.nonce = Number(cur?.nonce ?? 0n);
      if (bytesToHex(curCode) !== bytesToHex(preCode)) qo.code = bytesToHex(curCode);
      if (slots?.size) {
        const changed: Record<string, string> = {};
        for (const [k, v] of slots) {
          const now = await state.currentSlot(a, k);
          if (word(now) !== word(v)) changed[k] = word(now);
        }
        if (Object.keys(changed).length) qo.storage = changed;
      }
      if (Object.keys(qo).length) postOut[a] = qo;
      // geth's diffMode only lists accounts that changed, and only the slots that changed
      if (!postOut[a]) delete preOut[a];
      else if (po.storage && qo.storage) po.storage = Object.fromEntries(Object.entries(po.storage).filter(([k]) => k in qo.storage!));
      else if (!qo.storage) delete po.storage;
    }
  }
  return diff ? { pre: preOut, post: postOut } : preOut;
}
