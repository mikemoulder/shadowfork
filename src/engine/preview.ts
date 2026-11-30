// Wallet preview: what a transaction will do to the person signing it, before they sign.
// One simulation on current QIE state, read from the signer's side: what leaves, what arrives,
// which allowances they hand out, which contracts run, what it costs, and anything worth a warning.

import { decodeEventLog, parseAbi } from "viem";
import { labelFor } from "../core/abi.ts";
import { verifiedContract } from "../core/explorer.ts";
import { usdPrice } from "../core/oracle.ts";
import type { QieRpc } from "../core/rpc.ts";
import { formatUnits, tokenMeta } from "../core/tokens.ts";
import { traceCall, type CallRequest, type StateOverride } from "./engine.ts";
import { explainFailure, type RevertExplanation } from "./explain.ts";
import { assetChanges, gasAdvice, oracleReads, type AssetChange, type OracleRead } from "./simulate.ts";
import type { CallFrameOut } from "./tracer.ts";

const APPROVALS = parseAbi([
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event ApprovalForAll(address indexed owner, address indexed operator, bool approved)",
]);
const UNLIMITED = 2n ** 255n;

export interface Warning {
  level: "danger" | "caution" | "info";
  title: string;
  detail: string;
}

export interface Preview {
  block: number;
  status: "success" | "reverted";
  failure?: RevertExplanation;
  sends: AssetChange[];
  receives: AssetChange[];
  approvals: { token: string; symbol?: string; spender: string; spenderName?: string; amount: string; unlimited: boolean; all?: boolean }[];
  contracts: { address: string; name?: string; verified: boolean; calls: number }[];
  oracleReads: OracleRead[];
  fee: { gasUsed: number; gasLimit: number; billedGas: number; recommendedLimit: number; feeQie: string; feeUsd: number | null; priceStale: boolean };
  warnings: Warning[];
  summary: string;
}

export async function previewTransaction(rpc: QieRpc, call: CallRequest, block?: number, overrides?: Record<string, StateOverride>): Promise<Preview> {
  if (!call.from) throw new Error("a preview needs the signer: set from");
  const head = block ?? (await rpc.blockNumber());
  // A real wallet sends a gas price; without one, simulate at the current base fee so the fee is real.
  const gasPrice = call.gasPrice ?? call.maxFeePerGas ?? (await rpc.call<string>("eth_gasPrice").catch(() => "0x3b9aca00"));
  const r = await traceCall(rpc, { ...call, gasPrice: call.maxFeePerGas ? undefined : gasPrice }, head, { tracer: "callTracer", tracerConfig: { withLog: true } }, overrides);
  const me = call.from.toLowerCase();
  const warnings: Warning[] = [];

  const failure = r.status === "success" ? undefined : await explainFailure(r.callTrace);
  if (failure) warnings.push({ level: "danger", title: "This transaction will fail", detail: failure.summary });

  const changes = await assetChanges(rpc, r.callTrace, r.logs);
  const mine = changes.filter((c) => c.account === me);
  const sends = mine.filter((c) => c.delta.startsWith("-")).map((c) => ({ ...c, delta: c.delta.slice(1), formatted: c.formatted?.replace(/^-/, "") }));
  const receives = mine.filter((c) => !c.delta.startsWith("-"));

  // Allowances handed out by the signer.
  const approvals: Preview["approvals"] = [];
  for (const l of r.logs) {
    try {
      const ev = decodeEventLog({ abi: APPROVALS, topics: l.topics as [`0x${string}`], data: l.data as `0x${string}` });
      const a = ev.args as { owner: string; spender?: string; operator?: string; value?: bigint; approved?: boolean };
      if (a.owner.toLowerCase() !== me) continue;
      const spender = (a.spender ?? a.operator ?? "").toLowerCase();
      const meta = await tokenMeta(rpc, l.address).catch(() => ({ symbol: undefined, decimals: undefined }));
      const all = ev.eventName === "ApprovalForAll";
      const unlimited = all ? !!a.approved : (a.value ?? 0n) >= UNLIMITED;
      const amount = all ? (a.approved ? "all tokens" : "revoked") : unlimited ? "unlimited" : meta.decimals !== undefined ? formatUnits(a.value ?? 0n, meta.decimals) : String(a.value);
      const spenderCode = await rpc.getCode(spender).catch(() => "0x");
      const sv = await verifiedContract(spender);
      approvals.push({ token: l.address, symbol: meta.symbol, spender, spenderName: labelFor(spender) ?? sv?.name, amount, unlimited, all });
      if (unlimited) warnings.push({ level: "caution", title: `Unlimited ${meta.symbol ?? "token"} allowance`, detail: `${sv?.name ?? spender} can move all of your ${meta.symbol ?? "tokens"}, now and later, until you revoke it.` });
      if (spenderCode === "0x" && (a.value ?? 1n) > 0n) warnings.push({ level: "danger", title: "Allowance to a plain account", detail: `${spender} has no contract code. Allowances normally go to contracts; a personal address can take the tokens directly.` });
      else if (!sv && !labelFor(spender)) warnings.push({ level: "caution", title: "Allowance to an unverified contract", detail: `${spender} has no verified source on the QIE explorer.` });
    } catch {
      /* not an approval */
    }
  }

  // Every contract that ran code.
  const counts = new Map<string, number>();
  const walk = (f: CallFrameOut) => {
    if (f.to) counts.set(f.to!.toLowerCase(), (counts.get(f.to!.toLowerCase()) ?? 0) + 1);
    f.calls?.forEach(walk);
  };
  if (r.callTrace) walk(r.callTrace);
  const contracts: Preview["contracts"] = [];
  for (const [address, calls] of counts) {
    const code = await rpc.getCode(address).catch(() => "0x");
    if (code === "0x") continue;
    const v = await verifiedContract(address);
    contracts.push({ address, name: labelFor(address) ?? v?.name, verified: !!v, calls });
  }
  const unverified = contracts.filter((c) => !c.verified && !c.name);
  if (unverified.length) warnings.push({ level: "caution", title: `${unverified.length} unverified contract${unverified.length > 1 ? "s" : ""} run`, detail: `${unverified.map((c) => c.address).join(", ")} ${unverified.length > 1 ? "have" : "has"} no verified source on the QIE explorer.` });

  // Value sent to an address with no code.
  if (call.to && BigInt(call.value ?? 0) > 0n && call.data && call.data !== "0x" && (await rpc.getCode(call.to)) === "0x") {
    warnings.push({ level: "danger", title: "Calldata sent to a plain account", detail: "The target has no contract code, so the data does nothing and the value is simply sent." });
  }

  const reads = oracleReads(r.callTrace, r.blockTimestamp, labelFor);
  for (const o of reads.filter((x) => x.stale)) warnings.push({ level: "caution", title: `${o.label ?? "A price feed"} is ${(o.ageSec / 3600).toFixed(1)} hours old`, detail: `This transaction is priced with it, and ${labelFor(o.caller) ?? o.caller} does not reject old prices.` });

  // Fee in QIE and USD (QIE/USD from the QIE Oracle, with its age).
  // No gas limit from the wallet: price it at the recommended limit, as a wallet would after estimating.
  const g = gasAdvice(r.gasUsed, call.gas !== undefined ? r.gasLimit : Math.ceil(r.gasUsed * 1.25));
  const priceWei = BigInt(gasPrice);
  const feeWei = BigInt(g.chargedAtRequestedLimit) * priceWei;
  const q = await usdPrice(rpc, "QIE").catch(() => null);
  const priceStale = q ? Math.floor(Date.now() / 1000) - q.updatedAt > 3 * 3600 : false;
  const feeQie = formatUnits(feeWei, 18, 8);
  const feeUsd = q ? (Number(feeWei) / 1e18) * q.price : null;
  if (g.wastedGas > 0) warnings.push({ level: "info", title: "Gas limit higher than needed", detail: g.note });

  const sendTxt = sends.map((s) => `${s.formatted ?? s.delta} ${s.symbol ?? "tokens"}`).join(" and ");
  const recvTxt = receives.map((s) => `${s.formatted ?? s.delta} ${s.symbol ?? "tokens"}`).join(" and ");
  const summary = failure
    ? `This will fail: ${failure.reason ?? failure.kind}. You would still pay about ${feeQie} QIE in gas.`
    : `${sendTxt ? `You send ${sendTxt}` : "You send nothing"}${recvTxt ? ` and receive ${recvTxt}` : ""}${approvals.length ? `, and grant ${approvals.length} allowance${approvals.length > 1 ? "s" : ""}` : ""}. Fee about ${feeQie} QIE.`;

  return {
    block: head,
    status: r.status,
    failure,
    sends,
    receives,
    approvals,
    contracts,
    oracleReads: reads,
    fee: { gasUsed: g.gasUsed, gasLimit: g.requestedLimit, billedGas: g.chargedAtRequestedLimit, recommendedLimit: g.recommendedLimit, feeQie, feeUsd, priceStale },
    warnings: warnings.sort((a, b) => ["danger", "caution", "info"].indexOf(a.level) - ["danger", "caution", "info"].indexOf(b.level)),
    summary,
  };
}
