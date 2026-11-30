// Sandwich exposure: how much value a bot can take from a swap within the slippage it allows.
//
// For a Uniswap-V2-style router swap (QIEDEX), on one fork per attack size:
//   1. the attacker buys the same path first (pushing the price against the victim),
//   2. the victim's swap runs, and still has to clear its own amountOutMin,
//   3. the attacker sells back.
// The largest attack the victim's transaction survives is the exposure; the attacker's net gain
// and the victim's lost output are measured, not estimated. Then a safe amountOutMin is suggested.
// Scope: swaps that start from native QIE (swapExactETHForTokens), the common wallet case.

import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, maxUint256, parseAbi } from "viem";
import { labelFor } from "../core/abi.ts";
import type { QieRpc } from "../core/rpc.ts";
import { formatUnits, tokenMeta } from "../core/tokens.ts";
import { Fork, type CallRequest } from "./engine.ts";

const ROUTER = parseAbi([
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
]);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const ATTACKER = "0x00000000000000000000000000000000a77ac4e5";

export interface SandwichCase {
  frontrun: string; // native wei
  victimOut: string;
  victimSucceeds: boolean;
  attackerNet: string; // native wei, after the attacker's own gas at the victim's price
}
export interface SandwichReport {
  supported: boolean;
  reason?: string;
  router?: string;
  tokenOut?: { address: string; symbol?: string; decimals?: number };
  amountIn?: string;
  amountOutMin?: string;
  baselineOut?: string;
  allowedLossPct?: number;
  cases: SandwichCase[];
  worst?: { frontrun: string; victimOut: string; victimLoss: string; victimLossPct: number; attackerNet: string };
  suggestedAmountOutMin?: string;
  summary: string;
}

async function runSequence(rpc: QieRpc, block: number, victim: CallRequest, frontrun: bigint, path: readonly `0x${string}`[], router: string) {
  const fork = new Fork(rpc, block);
  await fork.applyOverrides({ [ATTACKER]: { balance: "0x" + (frontrun * 2n + 10n ** 24n).toString(16) }, [victim.from!]: { balance: "0x" + (BigInt(victim.value ?? 0) + 10n ** 24n).toString(16) } });
  const header = await fork.header(block, { zeroBaseFee: true });
  const send = async (c: CallRequest) => fork.run(await fork.unsignedTx(c, header), header, { unsigned: true });
  const tokenOut = path[path.length - 1];
  let bought = 0n;
  if (frontrun > 0n) {
    const buy = await send({ from: ATTACKER, to: router, value: "0x" + frontrun.toString(16), data: encodeFunctionData({ abi: ROUTER, functionName: "swapExactETHForTokens", args: [0n, [...path], ATTACKER, 2n ** 40n] }), gas: "0x1e8480" });
    if (buy.status !== "success") return null;
    bought = (decodeFunctionResult({ abi: ROUTER, functionName: "swapExactETHForTokens", data: buy.returnValue as `0x${string}` }) as readonly bigint[]).at(-1)!;
  }
  const v = await send({ ...victim, gas: victim.gas ?? "0x1e8480" });
  const victimOut = v.status === "success" ? (decodeFunctionResult({ abi: ROUTER, functionName: "swapExactETHForTokens", data: v.returnValue as `0x${string}` }) as readonly bigint[]).at(-1)! : 0n;
  let back = 0n;
  if (frontrun > 0n && v.status === "success") {
    await send({ from: ATTACKER, to: tokenOut, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [router as `0x${string}`, maxUint256] }) });
    const sell = await send({ from: ATTACKER, to: router, data: encodeFunctionData({ abi: ROUTER, functionName: "swapExactTokensForETH", args: [bought, 0n, [...path].reverse(), ATTACKER, 2n ** 40n] }), gas: "0x1e8480" });
    if (sell.status === "success") back = (decodeFunctionResult({ abi: ROUTER, functionName: "swapExactTokensForETH", data: sell.returnValue as `0x${string}` }) as readonly bigint[]).at(-1)!;
  }
  // If the victim reverts, the attacker would not sell into it; the attack simply does not happen.
  return { victimOk: v.status === "success", victimOut, attackerNet: v.status === "success" ? back - frontrun : 0n };
}

export async function sandwichExposure(rpc: QieRpc, victim: CallRequest, block?: number): Promise<SandwichReport> {
  const head = block ?? (await rpc.blockNumber());
  if (!victim.to || !victim.data || !victim.from) return { supported: false, reason: "needs from, to and data", cases: [], summary: "Not a swap." };
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: ROUTER, data: victim.data as `0x${string}` });
  } catch {
    return { supported: false, reason: "not a Uniswap-V2-style router swap", cases: [], summary: "Not a router swap: no sandwich check." };
  }
  if (decoded.functionName !== "swapExactETHForTokens") return { supported: false, reason: `${decoded.functionName} is not covered yet; swaps that start from QIE are`, cases: [], summary: `Sandwich check covers swaps that start from QIE; this is ${decoded.functionName}.` };
  const [amountOutMin, path] = decoded.args as unknown as [bigint, readonly `0x${string}`[]];
  const amountIn = BigInt(victim.value ?? 0);
  const router = victim.to.toLowerCase();
  const meta = await tokenMeta(rpc, path[path.length - 1]);
  const fmt = (v: bigint) => (meta.decimals !== undefined ? formatUnits(v, meta.decimals) : v.toString());

  const base = await runSequence(rpc, head, victim, 0n, path, router);
  if (!base?.victimOk) return { supported: true, router, cases: [], summary: "The swap fails on its own at this block; fix that first." };

  // Attack sizes relative to the victim's own input, from a tenth to 64 times.
  const sizes = [0.1, 0.5, 1, 2, 4, 8, 16, 32, 64].map((k) => (amountIn * BigInt(Math.round(k * 100))) / 100n);
  const cases: SandwichCase[] = [];
  for (const x of sizes) {
    const r = await runSequence(rpc, head, victim, x, path, router);
    if (!r) continue;
    cases.push({ frontrun: x.toString(), victimOut: r.victimOut.toString(), victimSucceeds: r.victimOk, attackerNet: r.attackerNet.toString() });
    if (!r.victimOk) break; // bigger attacks only fail harder
  }
  const viable = cases.filter((c) => c.victimSucceeds);
  const worstCase = viable.reduce<SandwichCase | null>((w, c) => (!w || BigInt(c.victimOut) < BigInt(w.victimOut) ? c : w), null);
  const loss = worstCase ? base.victimOut - BigInt(worstCase.victimOut) : 0n;
  const lossPct = base.victimOut > 0n ? Number((loss * 10000n) / base.victimOut) / 100 : 0;
  const allowedLossPct = base.victimOut > 0n ? Number(((base.victimOut - amountOutMin) * 10000n) / base.victimOut) / 100 : 0;
  const suggested = (base.victimOut * 995n) / 1000n; // 0.5% under the quote
  const out = labelFor(path[path.length - 1]) ?? meta.symbol ?? "tokens";
  const summary =
    amountOutMin === 0n
      ? `amountOutMin is 0: any bot can take the whole trade. In simulation a front-run of ${formatUnits(BigInt(worstCase?.frontrun ?? 0))} QIE cut the output from ${fmt(base.victimOut)} to ${fmt(BigInt(worstCase?.victimOut ?? 0))} ${out} (${lossPct}% lost). Set amountOutMin to about ${fmt(suggested)}.`
      : lossPct > 1
        ? `This swap allows ${allowedLossPct}% slippage, and a sandwich takes ${lossPct}% of the output (${fmt(loss)} ${out}). Tighten amountOutMin to about ${fmt(suggested)}.`
        : `Exposure is small: the largest sandwich the swap survives takes ${lossPct}% of the output.`;
  return {
    supported: true,
    router,
    tokenOut: { address: path[path.length - 1], symbol: meta.symbol, decimals: meta.decimals },
    amountIn: amountIn.toString(),
    amountOutMin: amountOutMin.toString(),
    baselineOut: base.victimOut.toString(),
    allowedLossPct,
    cases,
    worst: worstCase ? { frontrun: worstCase.frontrun, victimOut: worstCase.victimOut, victimLoss: loss.toString(), victimLossPct: lossPct, attackerNet: worstCase.attackerNet } : undefined,
    suggestedAmountOutMin: suggested.toString(),
    summary,
  };
}
