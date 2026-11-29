// Differential verification: re-execute real QIE mainnet transactions in our engine and diff
// every call frame, log and gas figure against what the QIE node itself reports.
// This is how we know the engine is right, and it runs again whenever the engine changes.

import type { QieRpc, RawTx } from "../core/rpc.ts";
import { replayTransaction } from "./engine.ts";
import type { CallFrameOut } from "./tracer.ts";

export interface TxVerdict {
  hash: string;
  block: number;
  frames: number;
  ok: boolean;
  mismatches: string[];
  ms: number;
  receiptGas: number;
  ourCharged: number;
}

function flatten(f: CallFrameOut, path = "0", out: { path: string; f: CallFrameOut }[] = []) {
  out.push({ path, f });
  (f.calls ?? []).forEach((c, i) => flatten(c, `${path}.${i}`, out));
  return out;
}
const lc = (s?: string) => (s ?? "").toLowerCase();
const num = (s?: string) => (s ? BigInt(s) : 0n);

export function diffTraces(ours: CallFrameOut, node: CallFrameOut): string[] {
  const a = flatten(ours);
  const b = flatten(node);
  const m: string[] = [];
  if (a.length !== b.length) m.push(`frame count ${a.length} vs node ${b.length}`);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i].f;
    const y = b[i].f;
    const p = a[i].path;
    if (x.type !== y.type) m.push(`${p} type ${x.type} vs ${y.type}`);
    if (lc(x.from) !== lc(y.from)) m.push(`${p} from ${x.from} vs ${y.from}`);
    if (lc(x.to) !== lc(y.to)) m.push(`${p} to ${x.to} vs ${y.to}`);
    if (lc(x.input) !== lc(y.input)) m.push(`${p} input differs`);
    if (num(x.gasUsed) !== num(y.gasUsed)) m.push(`${p} gasUsed ${num(x.gasUsed)} vs ${num(y.gasUsed)}`);
    if (lc(x.output ?? "0x") !== lc(y.output ?? "0x") && !(x.error && y.error)) m.push(`${p} output differs`);
    if (!!x.error !== !!y.error) m.push(`${p} error ${x.error ?? "none"} vs ${y.error ?? "none"}`);
    if (x.type !== "STATICCALL" && x.type !== "DELEGATECALL" && num(x.value) !== num(y.value)) m.push(`${p} value differs`);
  }
  return m;
}

export async function verifyTx(rpc: QieRpc, raw: RawTx, opts: { seedFromNode: boolean }): Promise<TxVerdict> {
  const t0 = Date.now();
  const [node, receipt] = await Promise.all([rpc.call<CallFrameOut>("debug_traceTransaction", [raw.hash, { tracer: "callTracer" }]), rpc.getReceipt(raw.hash)]);
  const mismatches: string[] = [];
  let frames = 0;
  let ourCharged = 0;
  try {
    const ours = await replayTransaction(rpc, raw.hash, { tracer: "callTracer", tracerConfig: { withLog: false } }, { seedFromNode: opts.seedFromNode });
    ourCharged = ours.qieGasCharged;
    frames = flatten(ours.callTrace!).length;
    mismatches.push(...diffTraces(ours.callTrace!, node));
    if ((ours.status === "success") !== (receipt!.status === "0x1")) mismatches.push(`status ${ours.status} vs receipt ${receipt!.status}`);
    if (ours.qieGasCharged !== Number(receipt!.gasUsed)) mismatches.push(`charged gas ${ours.qieGasCharged} vs receipt ${Number(receipt!.gasUsed)}`);
    const rl = receipt!.logs;
    if (ours.logs.length !== rl.length) mismatches.push(`logs ${ours.logs.length} vs receipt ${rl.length}`);
    else
      ours.logs.forEach((l, i) => {
        if (lc(l.address) !== lc(rl[i].address) || lc(l.data) !== lc(rl[i].data) || l.topics.join() !== rl[i].topics.map(lc).join()) mismatches.push(`log ${i} differs`);
      });
  } catch (e) {
    mismatches.push(`engine error: ${(e as Error).message.split("\n")[0].slice(0, 160)}`);
  }
  return { hash: raw.hash, block: Number(raw.blockNumber), frames, ok: mismatches.length === 0, mismatches, ms: Date.now() - t0, receiptGas: Number(receipt!.gasUsed), ourCharged };
}

/** Walk back from `fromBlock` collecting up to `count` transactions with distinct (to, selector) shapes first. */
export async function sampleTransactions(rpc: QieRpc, fromBlock: number, count: number, maxBlocks = 4000): Promise<RawTx[]> {
  const seen = new Set<string>();
  const picked: RawTx[] = [];
  const dupes: RawTx[] = [];
  // Prefer distinct (to, selector) shapes, but stop once there are enough transactions overall.
  // Blocks are fetched 20 at a time in one JSON-RPC batch.
  for (let b = fromBlock; b > fromBlock - maxBlocks && picked.length < count && picked.length + dupes.length < count * 4; b -= 20) {
    const nums = Array.from({ length: 20 }, (_, i) => b - i).filter((n) => n > 0);
    const blocks = await rpc.batch<{ transactions: RawTx[] } | null>(nums.map((n) => ["eth_getBlockByNumber", ["0x" + n.toString(16), true]]));
    for (const blk of blocks) {
      for (const t of blk?.transactions ?? []) {
        const shape = `${lc(t.to ?? "create")}:${t.input.slice(0, 10)}`;
        if (seen.has(shape)) dupes.push(t);
        else {
          seen.add(shape);
          picked.push(t);
        }
      }
    }
  }
  return [...picked, ...dupes].slice(0, count);
}
