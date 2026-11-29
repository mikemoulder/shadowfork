// Resolve selectors that are not in the local ABI. Local first; an optional lookup against
// the public OpenChain signature database (only the 4-byte selector is sent), cached in memory.
// Disable with SHADOWFORK_SIGNATURE_LOOKUP=0.

import { decodeFunctionData, toFunctionSelector, type AbiFunction } from "viem";
import { FUNCTIONS_ABI } from "./abi.ts";

const local = new Map<string, AbiFunction>();
for (const item of FUNCTIONS_ABI) if (item.type === "function") local.set(toFunctionSelector(item), item);

const remote = new Map<string, string | null>();

export function localSignature(selector: string): string | undefined {
  const f = local.get(selector.toLowerCase());
  return f ? `${f.name}(${f.inputs.map((i) => i.type).join(",")})` : undefined;
}

export async function lookupSignature(selector: string): Promise<string | undefined> {
  const sel = selector.toLowerCase();
  const l = localSignature(sel);
  if (l) return l;
  if (process.env.SHADOWFORK_SIGNATURE_LOOKUP === "0" || process.env.SHADOWFORK_MODE === "fixture") return undefined;
  if (remote.has(sel)) return remote.get(sel) ?? undefined;
  try {
    const res = await fetch(`https://api.openchain.xyz/signature-database/v1/lookup?function=${sel}&filter=true`, {
      signal: AbortSignal.timeout(4000),
    });
    const body = (await res.json()) as { result?: { function?: Record<string, { name: string }[] | null> } };
    const name = body.result?.function?.[sel]?.[0]?.name ?? null;
    remote.set(sel, name);
    return name ?? undefined;
  } catch {
    remote.set(sel, null);
    return undefined;
  }
}

export interface DecodedCall {
  selector: string;
  name?: string;
  signature?: string;
  args?: { name: string; type: string; value: unknown }[];
  source: "abi" | "signature-db" | "unknown" | "none";
}

export async function decodeCall(input: string | undefined): Promise<DecodedCall> {
  if (!input || input === "0x" || input.length < 10) return { selector: "0x", source: "none" };
  const selector = input.slice(0, 10).toLowerCase();
  const fn = local.get(selector);
  if (fn) {
    try {
      const { args } = decodeFunctionData({ abi: [fn], data: input as `0x${string}` });
      return {
        selector,
        name: fn.name,
        signature: localSignature(selector),
        args: fn.inputs.map((inp, i) => ({ name: inp.name ?? `arg${i}`, type: inp.type, value: (args as unknown[])?.[i] })),
        source: "abi",
      };
    } catch {
      /* fall through: same selector, different layout */
    }
  }
  const sig = await lookupSignature(selector);
  if (sig) return { selector, name: sig.split("(")[0], signature: sig, source: "signature-db" };
  return { selector, source: "unknown" };
}
