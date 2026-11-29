// Token and contract metadata, read from chain and cached.

import { decodeFunctionResult, encodeFunctionData } from "viem";
import { FUNCTIONS_ABI, labelFor, setLabel } from "./abi.ts";
import type { QieRpc } from "./rpc.ts";

export interface TokenMeta {
  address: string;
  symbol?: string;
  name?: string;
  decimals?: number;
}

const cache = new Map<string, Promise<TokenMeta>>();

export async function readView<T>(rpc: QieRpc, address: string, fn: string, block: number | "latest" = "latest", args: unknown[] = []): Promise<T | undefined> {
  try {
    const data = encodeFunctionData({ abi: FUNCTIONS_ABI, functionName: fn as never, args: args as never });
    const out = await rpc.ethCall(address, data, block);
    if (!out || out === "0x") return undefined;
    return decodeFunctionResult({ abi: FUNCTIONS_ABI, functionName: fn as never, data: out as `0x${string}` }) as T;
  } catch {
    return undefined;
  }
}

export function tokenMeta(rpc: QieRpc, address: string): Promise<TokenMeta> {
  const key = address.toLowerCase();
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const [symbol, name, decimals] = await Promise.all([
        readView<string>(rpc, address, "symbol"),
        readView<string>(rpc, address, "name"),
        readView<number>(rpc, address, "decimals"),
      ]);
      const meta = { address: key, symbol, name, decimals: decimals === undefined ? undefined : Number(decimals) };
      if (symbol && !labelFor(key)) setLabel(key, symbol);
      return meta;
    })();
    cache.set(key, p);
  }
  return p;
}

export function formatUnits(v: bigint, decimals = 18, maxFrac = 6): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${w}${frac ? "." + frac : ""}`;
}
