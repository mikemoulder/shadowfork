// Revert explainer: from a traced execution to "where it failed, why, and what to change".
//
// Walks the call tree to the frame where the failure started (the deepest failing frame on the
// path the error bubbled up), decodes its revert data with, in order: Error(string), Panic(uint256),
// the contract's verified ABI from the QIE explorer (custom errors), the public signature database.
// Then it matches the decoded reason against known failure patterns to suggest the fix. Failures that
// a caller caught (try/catch, low-level call) are listed separately.

import { decodeErrorResult, type Abi } from "viem";
import { labelFor } from "../core/abi.ts";
import { verifiedContract } from "../core/explorer.ts";
import { lookupSignature } from "../core/signatures.ts";
import type { CallFrameOut } from "./tracer.ts";

export interface RevertExplanation {
  reverted: boolean;
  /** Where the failure started. */
  origin?: { path: string; contract: string; label?: string; function?: string; failOp?: string };
  /** Frames the failure passed through on its way to the top, outermost first. */
  bubbledThrough: { path: string; contract: string; label?: string; function?: string }[];
  kind?: "revert-string" | "panic" | "custom-error" | "out-of-gas" | "invalid-opcode" | "empty-revert" | "other";
  reason?: string;
  args?: Record<string, string>;
  hint?: string;
  /** Inner calls that failed but were caught; the transaction went on. */
  caught: { path: string; contract: string; label?: string; function?: string; reason?: string }[];
  summary: string;
}

const PANIC: Record<string, string> = {
  "0x01": "assert(false)", "0x11": "arithmetic overflow or underflow", "0x12": "division or modulo by zero",
  "0x21": "invalid enum value", "0x22": "bad storage byte array", "0x31": "pop() on an empty array",
  "0x32": "array index out of bounds", "0x41": "too much memory allocated", "0x51": "call to an uninitialised function pointer",
};

const HINTS: [RegExp, string][] = [
  [/INSUFFICIENT_OUTPUT_AMOUNT|Too little received|amountOutMin|slippage/i, "The pool moved since the quote: the output fell below amountOutMin. Re-quote just before sending, or allow more slippage."],
  [/INSUFFICIENT_INPUT_AMOUNT|EXCESSIVE_INPUT_AMOUNT|Too much requested/i, "The input needed for this output rose above the maximum you set. Re-quote or raise amountInMax."],
  [/EXPIRED|deadline/i, "The deadline argument is in the past at this block. Use a later deadline."],
  [/UniswapV2: K|: K$/i, "The pair's constant-product check failed after the swap, usually a fee-on-transfer token or a wrong amount sent to the pair."],
  [/INSUFFICIENT_LIQUIDITY/i, "The pool does not hold enough of the output token for this amount."],
  [/TRANSFER_FROM_FAILED|transferFrom failed|ERC20InsufficientAllowance|insufficient allowance/i, "The spender's allowance (or the owner's balance) is too low. Approve the router or spender for at least this amount."],
  [/TRANSFER_FAILED|ERC20InsufficientBalance|exceeds balance|insufficient balance/i, "The sender does not hold enough of the token."],
  [/AccessControlUnauthorizedAccount|OwnableUnauthorizedAccount|caller is not the owner|not authori[sz]ed|only admin/i, "The caller lacks the role or ownership this function requires."],
  [/Pausable|EnforcedPause|paused/i, "The contract is paused."],
  [/ReentrancyGuard|reentrant/i, "The call re-entered a function protected against reentrancy."],
  [/price can't be negative|stale|round/i, "The price feed check failed."],
];

function hintFor(reason?: string, kind?: string): string | undefined {
  if (kind === "out-of-gas") return "The frame ran out of gas. Raise the gas limit; QIE bills at least half the limit, so keep it under twice the gas used.";
  if (kind === "empty-revert") return "The contract reverted without data: a require() with no message, a failed low-level call, or a call to an address with no code.";
  if (kind === "invalid-opcode") return "An invalid opcode ran. On QIE, TSTORE, TLOAD and MCOPY are invalid: check the contract was compiled for Shanghai or earlier.";
  for (const [re, h] of HINTS) if (reason && re.test(reason)) return h;
  return undefined;
}

const name = (f: CallFrameOut) => labelFor(f.to) ?? undefined;
async function nameOf(addr?: string) {
  return labelFor(addr) ?? (await verifiedContract(addr))?.name;
}

async function decodeData(data: string | undefined, contract: string | undefined): Promise<{ kind: RevertExplanation["kind"]; reason?: string; args?: Record<string, string> }> {
  if (!data || data === "0x") return { kind: "empty-revert" };
  const sel = data.slice(0, 10).toLowerCase();
  if (sel === "0x08c379a0") {
    try {
      const d = decodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ type: "string", name: "message" }] }], data: data as `0x${string}` });
      return { kind: "revert-string", reason: String(d.args?.[0]) };
    } catch { /* fall through */ }
  }
  if (sel === "0x4e487b71") {
    const code = "0x" + BigInt("0x" + data.slice(10, 74)).toString(16).padStart(2, "0");
    return { kind: "panic", reason: `Panic(${code}): ${PANIC[code] ?? "unknown panic code"}` };
  }
  const verified = await verifiedContract(contract);
  if (verified) {
    try {
      const d = decodeErrorResult({ abi: verified.abi as Abi, data: data as `0x${string}` });
      const item = (verified.abi as { type: string; name?: string; inputs?: { name?: string; type: string }[] }[]).find((x) => x.type === "error" && x.name === d.errorName);
      const args = Object.fromEntries((item?.inputs ?? []).map((inp, i) => [inp.name || `arg${i}`, String((d.args as unknown[])?.[i])]));
      return { kind: "custom-error", reason: `${d.errorName}(${Object.values(args).join(", ")})`, args };
    } catch { /* not in its ABI */ }
  }
  const sig = await lookupSignature(sel);
  if (sig) return { kind: "custom-error", reason: `${sig} (arguments not decoded)` };
  return { kind: "other", reason: `custom error ${sel}` };
}

export async function explainFailure(root: CallFrameOut | null): Promise<RevertExplanation> {
  const caught: RevertExplanation["caught"] = [];
  if (!root) return { reverted: false, bubbledThrough: [], caught, summary: "No trace." };

  // Caught failures: a failing frame whose parent did not fail.
  const walk = async (f: CallFrameOut, path: string, parentFailed: boolean) => {
    if (f.error && !parentFailed && path !== "0") {
      const d = await decodeData(f.output, f.to);
      caught.push({ path, contract: f.to ?? "", label: name(f), function: f.input?.slice(0, 10), reason: d.reason ?? f.error });
    }
    for (const [i, c] of (f.calls ?? []).entries()) await walk(c, `${path}.${i}`, !!f.error);
  };
  await walk(root, "0", false);

  if (!root.error) {
    return { reverted: false, bubbledThrough: [], caught, summary: caught.length ? `Succeeded. ${caught.length} inner call${caught.length > 1 ? "s" : ""} failed and ${caught.length > 1 ? "were" : "was"} caught.` : "Succeeded." };
  }

  // Follow the failure down: at each failing frame, the last failing child whose revert data the parent re-threw.
  const chain: { f: CallFrameOut; path: string }[] = [{ f: root, path: "0" }];
  for (let cur = chain[0]; ; ) {
    const kids = (cur.f.calls ?? []).map((c, i) => ({ f: c, path: `${cur.path}.${i}` })).filter((k) => k.f.error);
    const next = kids.reverse().find((k) => k.f.output === cur.f.output || cur.f.error === "out of gas" || !cur.f.output || cur.f.output === "0x" || k.f.error === "out of gas") ?? kids[0];
    if (!next) break;
    // Only descend if the parent's failure looks caused by the child (same data, or the parent reverted right after it).
    if (next.f.output !== cur.f.output && cur.f.output && cur.f.output !== "0x" && cur.f.error !== "out of gas") break;
    chain.push(next);
    cur = next;
  }
  const origin = chain[chain.length - 1];
  const of = origin.f;
  let kind: RevertExplanation["kind"];
  let reason: string | undefined;
  let args: Record<string, string> | undefined;
  if (of.error === "out of gas") kind = "out-of-gas";
  else if (/invalid opcode/i.test(of.error ?? "")) kind = "invalid-opcode";
  else ({ kind, reason, args } = await decodeData(of.output, of.to));
  // A parent that re-threw with its own message (e.g. a router wrapping a token failure) is the clearer reason.
  if ((kind === "empty-revert" || kind === "other") && root.output && root.output !== "0x") {
    const top = await decodeData(root.output, root.to);
    if (top.reason) ({ kind, reason, args } = top);
  }
  const hint = hintFor(reason, kind);
  const fn = (await import("../core/signatures.ts")).decodeCall;
  const where = await fn(of.input);
  const originOut = { path: origin.path, contract: of.to ?? "", label: await nameOf(of.to), function: where.name ?? of.input?.slice(0, 10), failOp: of.failOp };
  const bubbled = await Promise.all(chain.slice(0, -1).map(async ({ f, path }) => ({ path, contract: f.to ?? "", label: await nameOf(f.to), function: (await fn(f.input)).name ?? f.input?.slice(0, 10) })));
  const at = `${originOut.label ?? originOut.contract}.${originOut.function ?? "fallback"}`;
  const why = kind === "out-of-gas" ? "ran out of gas" : reason ? `reverted with ${reason}` : "reverted without a reason";
  const via = bubbled.length > 1 || (bubbled.length === 1 && origin.path !== "0") ? `, and the failure bubbled up through ${bubbled.map((b) => `${b.label ?? b.contract}.${b.function}`).join(" → ")}` : "";
  return {
    reverted: true,
    origin: originOut,
    bubbledThrough: bubbled,
    kind,
    reason,
    args,
    hint,
    caught,
    summary: `${at} (frame ${origin.path}) ${why}${via}.${hint ? " " + hint : ""}`,
  };
}
