// Deterministic rule evaluation. Pure given its inputs (prices are injected), so every rule
// is unit-tested without a network. The indexer feeds it decoded events in block order.

import { createHash } from "node:crypto";
import { MAX_UINT256, ROLE_NAMES, labelFor } from "./abi.ts";
import { policyEvidence, type CompiledPolicy, type Rule } from "./policy.ts";
import { formatUnits } from "./tokens.ts";
import type { Alert, DecodedLog, Evidence, OracleStatus } from "./types.ts";

export interface ChainEvent extends DecodedLog {
  block: number;
  timestamp: number;
  txHash: string;
}

export interface PriceQuote {
  price: number;
  updatedAt: number;
}

export interface EngineContext {
  now: number; // unix seconds
  price?: (symbol: string) => Promise<PriceQuote | null>;
  tokenDecimals?: (token: string) => Promise<number | undefined>;
  tokenSymbol?: (token: string) => Promise<string | undefined>;
}

type AlertDraft = Omit<Alert, "id" | "createdAt" | "actions">;

/** Rolling reserve history per pair, for liquidity_drop. */
export class LiquidityWindow {
  private hist = new Map<string, { t: number; r0: bigint; r1: bigint; block: number; tx: string; logIndex: number }[]>();
  push(pair: string, t: number, r0: bigint, r1: bigint, block: number, tx: string, logIndex: number) {
    const k = pair.toLowerCase();
    const h = this.hist.get(k) ?? [];
    h.push({ t, r0, r1, block, tx, logIndex });
    // keep at most a day of points
    while (h.length > 1 && h[0].t < t - 86_400) h.shift();
    this.hist.set(k, h);
  }
  /** Largest drop (percent) of either reserve against the max within the window. */
  drop(pair: string, windowSec: number) {
    const h = this.hist.get(pair.toLowerCase());
    if (!h || h.length < 2) return null;
    const cur = h[h.length - 1];
    const inWin = h.filter((p) => p.t >= cur.t - windowSec);
    let best = { pct: 0, side: 0 as 0 | 1, from: inWin[0] };
    for (const p of inWin) {
      for (const side of [0, 1] as const) {
        const a = side === 0 ? p.r0 : p.r1;
        const b = side === 0 ? cur.r0 : cur.r1;
        if (a > 0n && b < a) {
          const pct = Number(((a - b) * 10_000n) / a) / 100;
          if (pct > best.pct) best = { pct, side, from: p };
        }
      }
    }
    return { ...best, cur };
  }
}

function bytes32Text(h?: string) {
  if (!h) return "unknown";
  try {
    const t = Buffer.from(h.slice(2), "hex").toString("utf8").replace(/\0+$/, "");
    return /^[\x20-\x7e]+$/.test(t) ? t : h.slice(0, 10);
  } catch {
    return h.slice(0, 10);
  }
}

function inScope(rule: Rule, policy: CompiledPolicy, address: string) {
  const scope = rule.contracts?.length ? rule.contracts : policy.policy.contracts;
  return scope.length === 0 || scope.some((c) => c.toLowerCase() === address.toLowerCase());
}

function dedupe(...parts: (string | number)[]) {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

export async function evaluateEvent(
  ev: ChainEvent,
  policy: CompiledPolicy,
  version: number,
  liq: LiquidityWindow,
  ctx: EngineContext,
): Promise<AlertDraft[]> {
  const out: AlertDraft[] = [];
  const a = ev.args ?? {};
  const logEv: Evidence = { kind: "log", hash: ev.txHash, logIndex: ev.logIndex, address: ev.address };
  const name = ev.addressLabel ?? labelFor(ev.address) ?? ev.address;

  if (ev.event === "Sync") liq.push(ev.address, ev.timestamp, BigInt(a.reserve0), BigInt(a.reserve1), ev.block, ev.txHash, ev.logIndex);

  for (const rule of policy.policy.rules) {
    if (!inScope(rule, policy, ev.address)) continue;
    const base = {
      severity: rule.severity,
      ruleId: rule.id,
      policyId: policy.policyId,
      policyVersion: version,
      policyHash: policy.contentHash,
      contract: ev.address,
      block: ev.block,
      txHash: ev.txHash,
    };
    const pe = policyEvidence(policy, version, rule.id);
    const push = (title: string, detail: string, extra: Evidence[] = []) =>
      out.push({ ...base, title, detail, evidence: [logEv, ...extra, pe], dedupeKey: dedupe(policy.policyId, rule.id, ev.txHash, ev.logIndex) });

    switch (rule.on) {
      case "ownership_changed":
        if (ev.event === "OwnershipTransferred" || ev.event === "OwnershipTransferStarted") {
          if (BigInt(a.previousOwner ?? 0) === 0n) {
            // Constructor-time Ownable initialisation, not a change of control.
            out.push({ ...base, severity: "info", title: `Initial owner set on ${name}`, detail: `owner ${a.newOwner}`, evidence: [logEv, pe], dedupeKey: dedupe(policy.policyId, rule.id, ev.txHash, ev.logIndex) });
          } else if (BigInt(a.newOwner ?? 0) === 0n) push(`Ownership renounced on ${name}`, `${a.previousOwner} gave up ownership`);
          else push(`Ownership ${ev.event === "OwnershipTransferStarted" ? "transfer started" : "changed"} on ${name}`, `${a.previousOwner} -> ${a.newOwner}`);
        }
        break;
      case "role_granted":
        if (ev.event === "RoleGranted") push(`${ROLE_NAMES[a.role] ?? "Role " + a.role.slice(0, 10)} granted on ${name}`, `to ${a.account}, by ${a.sender}`);
        break;
      case "proxy_upgraded":
        if (ev.event === "Upgraded" || ev.event === "AdminChanged" || ev.event === "BeaconUpgraded") push(`Proxy ${ev.event} on ${name}`, JSON.stringify(a));
        break;
      case "paused":
        if (ev.event === "Paused" || ev.event === "GuardPaused") push(`${name} paused`, `by ${a.by ?? a.account}`);
        break;
      case "guard_blocked":
        if (ev.event === "Blocked") {
          const reason = bytes32Text(a.reason);
          const native = BigInt(a.token ?? 0) === 0n;
          const amt = native ? `${formatUnits(BigInt(a.amount), 18)} native` : `${a.amount} of token ${a.token}`;
          push(`TreasuryGuard blocked a withdrawal: ${reason}`, `${labelFor(a.account) ?? a.account} tried to send ${amt} to ${a.to}. Refused on-chain; no funds moved.`);
        }
        break;
      case "unlimited_approval":
        if (ev.event === "Approval" && BigInt(a.value ?? 0) >= MAX_UINT256 / 2n) push(`Unlimited approval on ${name}`, `${a.owner} approved ${a.spender} for the full balance`);
        break;
      case "large_transfer": {
        if (ev.event !== "Transfer" || a.value === undefined) break;
        if (rule.token && rule.token.toLowerCase() !== ev.address.toLowerCase()) break;
        const decimals = (await ctx.tokenDecimals?.(ev.address)) ?? 18;
        const symbol = (await ctx.tokenSymbol?.(ev.address)) ?? name;
        const amount = BigInt(a.value);
        const human = formatUnits(amount, decimals);
        if (rule.threshold !== undefined) {
          const [w, f = ""] = rule.threshold.split(".");
          const thr = BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
          if (amount >= thr) push(`Large transfer: ${human} ${symbol}`, `${a.from} -> ${a.to} (threshold ${rule.threshold} ${symbol})`);
        } else if (rule.threshold_usd !== undefined && rule.price_feed) {
          const q = await ctx.price?.(rule.price_feed);
          if (!q) {
            // Never treat a missing price as zero.
            out.push({ ...base, severity: "medium", title: `Price unavailable for ${rule.price_feed}: transfer not valued`, detail: `${human} ${symbol} moved, but the ${rule.price_feed}/USD feed could not be read, so rule ${rule.id} could not be evaluated.`, evidence: [logEv, pe], dedupeKey: dedupe(policy.policyId, rule.id, ev.txHash, ev.logIndex, "noprice") });
            break;
          }
          const usd = (Number(amount) / 10 ** decimals) * q.price;
          const age = ctx.now - q.updatedAt;
          const stale = age > (rule.max_price_age_seconds ?? 3600);
          const priceEv: Evidence = { kind: "oracle", address: rule.price_feed, roundId: "latest", updatedAt: q.updatedAt, answer: String(q.price) };
          if (usd >= rule.threshold_usd)
            push(`Large ${symbol} transfer: ~$${Math.round(usd).toLocaleString("en-US")}`, `${human} ${symbol} at $${q.price} (${rule.price_feed} oracle${stale ? `, STALE: ${Math.round(age / 3600)}h old` : ""}). ${a.from} -> ${a.to}`, [priceEv]);
          else if (stale && usd >= rule.threshold_usd * 0.5)
            out.push({ ...base, severity: "low", title: `Transfer near threshold valued with a stale price`, detail: `${human} ${symbol} ~= $${Math.round(usd)} using a ${Math.round(age / 3600)}h old ${rule.price_feed} price. The real value may exceed $${rule.threshold_usd}.`, evidence: [logEv, priceEv, pe], dedupeKey: dedupe(policy.policyId, rule.id, ev.txHash, ev.logIndex, "stale") });
        }
        break;
      }
      case "liquidity_drop": {
        if (ev.event !== "Sync") break;
        const d = liq.drop(ev.address, rule.window_seconds ?? 300);
        if (d && d.pct >= (rule.threshold_percent ?? 100)) {
          out.push({
            ...base,
            title: `Liquidity dropped ${d.pct.toFixed(1)}% on ${name}`,
            detail: `reserve${d.side} fell from ${d.side === 0 ? d.from.r0 : d.from.r1} to ${d.side === 0 ? d.cur.r0 : d.cur.r1} within ${rule.window_seconds}s (blocks ${d.from.block} to ${d.cur.block}).`,
            evidence: [{ kind: "log", hash: d.from.tx, logIndex: d.from.logIndex, address: ev.address }, logEv, pe],
            // one alert per pair per window bucket
            dedupeKey: dedupe(policy.policyId, rule.id, ev.address, Math.floor(ev.timestamp / (rule.window_seconds ?? 300))),
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** oracle_stale rules run on a timer, not on events. */
export function evaluateOracles(feeds: OracleStatus[], policy: CompiledPolicy, version: number, now: number, head: number): AlertDraft[] {
  const out: AlertDraft[] = [];
  for (const rule of policy.policy.rules) {
    if (rule.on !== "oracle_stale") continue;
    for (const f of feeds) {
      if (rule.feeds && !rule.feeds.includes(f.symbol)) continue;
      const age = now - f.updatedAt;
      if (f.status === "unreadable" || age > (rule.max_age_seconds ?? 3600)) {
        out.push({
          severity: rule.severity,
          ruleId: rule.id,
          policyId: policy.policyId,
          policyVersion: version,
          policyHash: policy.contentHash,
          title: f.status === "unreadable" ? `${f.symbol}/USD oracle unreadable` : `${f.symbol}/USD oracle stale: ${Math.round(age / 3600)}h since last update`,
          detail: f.status === "unreadable" ? "latestRoundData() call failed." : `Round ${f.roundId}, answer ${f.price}, updated at ${new Date(f.updatedAt * 1000).toISOString()}. Limit ${rule.max_age_seconds}s.${f.observedHeartbeatSec ? ` Observed heartbeat ~${f.observedHeartbeatSec}s.` : ""}`,
          contract: f.address,
          block: head,
          evidence: [{ kind: "oracle", address: f.address, roundId: f.roundId, updatedAt: f.updatedAt, answer: f.answer }, policyEvidence(policy, version, rule.id)],
          // one alert per feed per round: a new stale alert only when the stale round changes
          dedupeKey: dedupe(policy.policyId, rule.id, f.address, f.roundId),
        });
      }
    }
  }
  return out;
}
