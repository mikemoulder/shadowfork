// QIE's explorer is Blockscout. Its etherscan-compatible API returns the verified ABI and
// contract name for an address, which lets traces decode any verified contract by name.
// Cached per address; disabled in fixture mode and with SHADOWFORK_EXPLORER_LOOKUP=0.

import type { Abi } from "viem";

export interface VerifiedContract {
  name: string;
  abi: Abi;
  compiler?: string;
  proxy?: boolean;
}

const cache = new Map<string, Promise<VerifiedContract | null>>();

export function verifiedContract(address: string | undefined | null, explorer = process.env.QIE_EXPLORER || "https://mainnet.qie.digital"): Promise<VerifiedContract | null> {
  if (!address || process.env.SHADOWFORK_EXPLORER_LOOKUP === "0" || process.env.SHADOWFORK_MODE === "fixture") return Promise.resolve(null);
  const key = address.toLowerCase();
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetch(`${explorer}/api?module=contract&action=getsourcecode&address=${key}`, { signal: AbortSignal.timeout(5000) });
        const j = (await res.json()) as { result?: { ContractName?: string; ABI?: string; CompilerVersion?: string; IsProxy?: string }[] };
        const r = j.result?.[0];
        if (!r?.ContractName || !r.ABI || r.ABI.startsWith("Contract source code not verified")) return null;
        return { name: r.ContractName, abi: JSON.parse(r.ABI) as Abi, compiler: r.CompilerVersion, proxy: r.IsProxy === "true" };
      } catch {
        return null;
      }
    })();
    cache.set(key, p);
  }
  return p;
}
