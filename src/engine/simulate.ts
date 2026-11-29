// Higher-level simulation on top of the engine:
//   simulateV1      eth_simulateV1 (multi-call, multi-block-state simulation with overrides)
//   assetChanges    who gained and lost what (native + ERC-20), from the traced execution
//   gasAdvice       QIE bills max(gasUsed, gasLimit/2): the cheapest safe gas limit, in QIE

import { decodeEventLog, parseAbi } from "viem";
import type { QieRpc } from "../core/rpc.ts";
import { tokenMeta, formatUnits } from "../core/tokens.ts";
import { Fork, qieCharged, type CallRequest, type ExecutionReport, type StateOverride } from "./engine.ts";
import type { CallFrameOut } from "./tracer.ts";

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
// Wrapped-native (WETH9-style, e.g. WQIE) mints and burns without a Transfer event.
const DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export interface AssetChange {
  account: string;
  asset: string; // "native" or token address
  symbol?: string;
  decimals?: number;
  delta: string; // signed integer
  formatted?: string;
}

/** Native flows from the call tree (value on successful frames) + ERC-20 Transfer logs. */
export async function assetChanges(rpc: QieRpc, trace: CallFrameOut | null, logs: { address: string; topics: string[]; data: string }[]): Promise<AssetChange[]> {
  const deltas = new Map<string, bigint>();
  const add = (acct: string, asset: string, v: bigint) => {
    const k = `${acct.toLowerCase()}|${asset.toLowerCase()}`;
    deltas.set(k, (deltas.get(k) ?? 0n) + v);
  };
  const walk = (f: CallFrameOut) => {
    if (f.error) return; // a failed frame moved nothing
    const v = f.value ? BigInt(f.value) : 0n;
    if (v > 0n && f.to && f.type !== "DELEGATECALL") {
      add(f.from, "native", -v);
      add(f.to, "native", v);
    }
    f.calls?.forEach(walk);
  };
  if (trace) walk(trace);
  for (const l of logs) {
    const t0 = l.topics[0]?.toLowerCase();
    if ((t0 === DEPOSIT_TOPIC || t0 === WITHDRAWAL_TOPIC) && l.topics.length === 2) {
      const who = "0x" + l.topics[1].slice(-40);
      const wad = BigInt(l.data);
      add(who, l.address, t0 === DEPOSIT_TOPIC ? wad : -wad);
      continue;
    }
    if (t0 !== TRANSFER_TOPIC || l.topics.length !== 3) continue;
    try {
      const ev = decodeEventLog({ abi: TRANSFER, topics: l.topics as [`0x${string}`], data: l.data as `0x${string}` });
      const a = ev.args as { from: string; to: string; value: bigint };
      add(a.from, l.address, -a.value);
      add(a.to, l.address, a.value);
    } catch {
      /* ERC-721 Transfer has 4 topics; skipped above */
    }
  }
  const out: AssetChange[] = [];
  for (const [k, d] of deltas) {
    if (d === 0n) continue;
    const [account, asset] = k.split("|");
    if (asset === "native") out.push({ account, asset, symbol: rpc.config.nativeSymbol, decimals: 18, delta: d.toString(), formatted: formatUnits(d, 18) });
    else {
      const m = await tokenMeta(rpc, asset).catch(() => ({ symbol: undefined, decimals: undefined }));
      out.push({ account, asset, symbol: m.symbol, decimals: m.decimals, delta: d.toString(), formatted: m.decimals !== undefined ? formatUnits(d, m.decimals) : undefined });
    }
  }
  return out.sort((a, b) => a.account.localeCompare(b.account));
}

export interface GasAdvice {
  gasUsed: number;
  requestedLimit: number;
  chargedAtRequestedLimit: number;
  recommendedLimit: number;
  chargedAtRecommended: number;
  wastedGas: number;
  note: string;
}

/**
 * QIE charges max(gasUsed, gasLimit/2). Any limit in [gasUsed, 2*gasUsed] costs exactly gasUsed,
 * so the recommendation keeps 25% headroom for state drift and still pays only for gas used.
 */
export function gasAdvice(gasUsed: number, requestedLimit: number): GasAdvice {
  const recommended = Math.min(Math.ceil(gasUsed * 1.25), gasUsed * 2);
  const atReq = Number(qieCharged(BigInt(gasUsed), BigInt(requestedLimit)));
  const atRec = Number(qieCharged(BigInt(gasUsed), BigInt(recommended)));
  return {
    gasUsed,
    requestedLimit,
    chargedAtRequestedLimit: atReq,
    recommendedLimit: recommended,
    chargedAtRecommended: atRec,
    wastedGas: atReq - atRec,
    note:
      atReq > atRec
        ? `QIE bills at least half the gas limit. A limit of ${requestedLimit.toLocaleString("en-US")} is billed ${atReq.toLocaleString("en-US")} gas for ${gasUsed.toLocaleString("en-US")} gas of work; ${recommended.toLocaleString("en-US")} would be billed ${atRec.toLocaleString("en-US")}.`
        : "The gas limit is already within 2x of the gas used, so QIE bills only the gas used.",
  };
}

// ── eth_simulateV1 ──

export interface SimBlock {
  stateOverrides?: Record<string, StateOverride>;
  blockOverrides?: { number?: string; time?: string; baseFeePerGas?: string };
  calls: CallRequest[];
}

export async function simulateV1(rpc: QieRpc, payload: { blockStateCalls: SimBlock[]; traceTransfers?: boolean; validation?: boolean }, baseBlock: number) {
  const fork = new Fork(rpc, baseBlock);
  const out = [];
  let number = baseBlock;
  const base = await rpc.getBlock(baseBlock, false);
  let time = Number(base?.timestamp ?? Math.floor(Date.now() / 1000));
  for (const sb of payload.blockStateCalls) {
    number = sb.blockOverrides?.number ? Number(sb.blockOverrides.number) : number + 1;
    time = sb.blockOverrides?.time ? Number(sb.blockOverrides.time) : time + 2;
    await fork.applyOverrides(sb.stateOverrides);
    const header = await fork.header(baseBlock, { zeroBaseFee: !payload.validation, number, timestamp: time });
    const calls = [];
    let gasUsedTotal = 0;
    for (const c of sb.calls) {
      const tx = await fork.unsignedTx(c, header);
      const r: ExecutionReport = await fork.run(tx, header, { trace: { tracer: "callTracer", tracerConfig: { withLog: true } }, unsigned: !payload.validation });
      gasUsedTotal += r.gasUsed;
      // Unsigned simulation does not bump the nonce; do it so sequential calls from one sender behave.
      if (!payload.validation && c.from) {
        const { createAddressFromString } = await import("@ethereumjs/util");
        const A = createAddressFromString(c.from as `0x${string}`);
        const acct = await fork.state.getAccount(A);
        if (acct) {
          acct.nonce += 1n;
          await fork.state.putAccount(A, acct);
        }
      }
      calls.push({
        status: r.status === "success" ? "0x1" : "0x0",
        returnData: r.returnValue,
        gasUsed: "0x" + r.gasUsed.toString(16),
        logs: r.logs.map((l, i) => ({ ...l, logIndex: "0x" + i.toString(16), blockNumber: "0x" + number.toString(16) })),
        ...(r.error ? { error: { code: r.error === "execution reverted" ? 3 : -32015, message: r.revertReason ? `execution reverted: ${r.revertReason}` : r.error, data: r.returnValue } } : {}),
      });
    }
    out.push({ number: "0x" + number.toString(16), timestamp: "0x" + time.toString(16), gasUsed: "0x" + gasUsedTotal.toString(16), baseFeePerGas: "0x0", calls });
  }
  return out;
}

// ── Oracle reads inside an execution ──

export interface OracleRead {
  feed: string;
  label?: string;
  caller: string;
  path: string;
  answer: string;
  updatedAt: number;
  ageSec: number;
  stale: boolean;
}

const LATEST_ROUND_DATA = "0xfeaf968c";
const LATEST_ANSWER = "0x50d25bcd";

/**
 * Every price-feed read in the call tree (AggregatorV3 latestRoundData), with the feed's age at
 * the time the transaction executed. A protocol that prices collateral from a stale feed shows up here.
 */
export function oracleReads(trace: CallFrameOut | null, blockTimestamp: number, labelFor: (a: string) => string | undefined, maxAgeSec = Number(process.env.SHADOWFORK_ORACLE_MAX_AGE || 3 * 3600)): OracleRead[] {
  const out: OracleRead[] = [];
  const walk = (f: CallFrameOut, path: string) => {
    const sel = f.input?.slice(0, 10).toLowerCase();
    if (f.to && !f.error && sel === LATEST_ROUND_DATA && f.output && f.output.length >= 2 + 64 * 5) {
      const w = (i: number) => BigInt("0x" + f.output!.slice(2 + 64 * i, 2 + 64 * (i + 1)));
      const updatedAt = Number(w(3));
      const age = blockTimestamp - updatedAt;
      out.push({ feed: f.to, label: labelFor(f.to), caller: f.from, path, answer: BigInt.asIntN(256, w(1)).toString(), updatedAt, ageSec: age, stale: age > maxAgeSec });
    }
    void LATEST_ANSWER;
    f.calls?.forEach((c, i) => walk(c, `${path}.${i}`));
  };
  if (trace) walk(trace, "0");
  return out;
}
