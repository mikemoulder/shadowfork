// QIE Oracle health. Reads every official feed, then measures how often each one actually
// updates from its AnswerUpdated history, so "stale" is judged against the feed's own
// observed heartbeat rather than a guess.

import { decodeFunctionResult, encodeFunctionData, toEventSelector } from "viem";
import { FUNCTIONS_ABI, QIE_ORACLE_FEEDS, type FeedInfo } from "./abi.ts";
import type { QieRpc } from "./rpc.ts";
import type { Finding, OracleStatus } from "./types.ts";

export const ANSWER_UPDATED = toEventSelector("event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)");

/** Hard ceiling regardless of heartbeat (seconds). Override with SHADOWFORK_ORACLE_MAX_AGE. */
const MAX_AGE = Number(process.env.SHADOWFORK_ORACLE_MAX_AGE || 6 * 3600);

async function latestRound(rpc: QieRpc, feed: string, block: number | "latest" = "latest") {
  const data = encodeFunctionData({ abi: FUNCTIONS_ABI, functionName: "latestRoundData" });
  const out = await rpc.ethCall(feed, data, block);
  const [roundId, answer, , updatedAt] = decodeFunctionResult({ abi: FUNCTIONS_ABI, functionName: "latestRoundData", data: out as `0x${string}` }) as readonly [bigint, bigint, bigint, bigint, bigint];
  return { roundId, answer, updatedAt: Number(updatedAt) };
}

export async function feedStatus(rpc: QieRpc, feed: FeedInfo, head: number, now = Math.floor(Date.now() / 1000), lookbackBlocks = 20_000): Promise<OracleStatus> {
  const findings: Finding[] = [];
  try {
    const decOut = await rpc.ethCall(feed.address, encodeFunctionData({ abi: FUNCTIONS_ABI, functionName: "decimals" }));
    const decimals = Number(BigInt(decOut));
    const r = await latestRound(rpc, feed.address);
    const logs = await rpc.getLogs({ address: feed.address, topics: [ANSWER_UPDATED], fromBlock: Math.max(0, head - lookbackBlocks), toBlock: head });
    const times = logs.map((l) => Number(BigInt(l.data))).sort((a, b) => a - b);
    const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
    const p90 = gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.9))] : null;
    const answers = logs.map((l) => BigInt(l.topics[1]));
    const last = answers.at(-1);
    const prev = answers.at(-2);
    const lastChangePct = last !== undefined && prev !== undefined && prev !== 0n ? (Number(last - prev) / Number(prev)) * 100 : null;

    const ageSec = now - r.updatedAt;
    let status: OracleStatus["status"] = "fresh";
    const ev = { kind: "oracle" as const, address: feed.address, roundId: r.roundId.toString(), updatedAt: r.updatedAt, answer: r.answer.toString() };
    if (ageSec > MAX_AGE || (p90 !== null && ageSec > p90 * 4 && ageSec > 3600)) {
      status = "stale";
      findings.push({
        id: `O-${feed.symbol}-stale`,
        severity: "high",
        title: `${feed.symbol}/USD feed is stale`,
        detail: `Last update ${fmtAge(ageSec)} ago${p90 ? `, while this feed normally updates within ${fmtAge(p90)}` : ""}. Contracts that read it without checking updatedAt will price against old data.`,
        evidence: [ev],
      });
    } else if (p90 !== null && ageSec > p90 * 2) {
      status = "late";
      findings.push({ id: `O-${feed.symbol}-late`, severity: "medium", title: `${feed.symbol}/USD update is late`, detail: `Last update ${fmtAge(ageSec)} ago; usual interval is under ${fmtAge(p90)}.`, evidence: [ev] });
    }
    if (lastChangePct !== null && Math.abs(lastChangePct) > 10) {
      findings.push({ id: `O-${feed.symbol}-jump`, severity: "medium", title: `${feed.symbol}/USD moved ${lastChangePct.toFixed(1)}% in one round`, detail: "A single-round move this large is worth checking against another source before acting on it.", evidence: [ev] });
    }
    if (r.answer <= 0n) findings.push({ id: `O-${feed.symbol}-nonpos`, severity: "critical", title: `${feed.symbol}/USD answer is not positive`, detail: `answer = ${r.answer}`, evidence: [ev] });

    return {
      symbol: feed.symbol,
      asset: feed.asset,
      address: feed.address,
      decimals,
      answer: r.answer.toString(),
      price: Number(r.answer) / 10 ** decimals,
      roundId: r.roundId.toString(),
      updatedAt: r.updatedAt,
      ageSec,
      observedHeartbeatSec: p90,
      updatesObserved: logs.length,
      lastChangePct,
      status,
      findings,
    };
  } catch (err) {
    return {
      symbol: feed.symbol, asset: feed.asset, address: feed.address, decimals: 0, answer: "0", price: 0, roundId: "0", updatedAt: 0, ageSec: 0,
      observedHeartbeatSec: null, updatesObserved: 0, lastChangePct: null, status: "unreadable",
      findings: [{ id: `O-${feed.symbol}-unreadable`, severity: "high", title: `${feed.symbol}/USD feed unreadable`, detail: String((err as Error).message ?? err), evidence: [] }],
    };
  }
}

export async function allFeeds(rpc: QieRpc): Promise<OracleStatus[]> {
  const head = await rpc.blockNumber();
  // Small fixed concurrency: fast, but polite to the public RPCs.
  const out: OracleStatus[] = new Array(QIE_ORACLE_FEEDS.length);
  let next = 0;
  await Promise.all(
    [0, 1, 2, 3].map(async () => {
      while (next < QIE_ORACLE_FEEDS.length) {
        const i = next++;
        out[i] = await feedStatus(rpc, QIE_ORACLE_FEEDS[i], head);
      }
    }),
  );
  return out;
}

export async function usdPrice(rpc: QieRpc, symbol: string): Promise<{ price: number; updatedAt: number } | null> {
  const feed = QIE_ORACLE_FEEDS.find((f) => f.symbol.toUpperCase() === symbol.toUpperCase());
  if (!feed) return null;
  const r = await latestRound(rpc, feed.address);
  const decOut = await rpc.ethCall(feed.address, encodeFunctionData({ abi: FUNCTIONS_ABI, functionName: "decimals" }));
  return { price: Number(r.answer) / 10 ** Number(BigInt(decOut)), updatedAt: r.updatedAt };
}

export function fmtAge(s: number): string {
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}
