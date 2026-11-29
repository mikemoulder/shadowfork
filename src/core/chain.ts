// QIE network constants. Every value here was checked against docs.qie.digital and a live
// eth_chainId call on 2026-11-29 (see recon/spike-log.md). Override with env vars.

export type Network = "mainnet" | "testnet" | "local";

export interface ChainConfig {
  network: Network;
  chainId: number;
  rpcUrls: string[];
  explorer: string;
  nativeSymbol: string;
  /** eth_getLogs rejects ranges wider than this ("maximum [from, to] blocks distance: 10000"). */
  maxLogRange: number;
  /** Seconds. CometBFT produces a block roughly every 2s with single-block finality. */
  blockTimeSec: number;
}

const MAINNET_RPCS = [1, 2, 3, 4, 5].map((i) => `https://rpc${i}mainnet.qie.digital/`);
const TESTNET_RPCS = [1, 2, 3, 4, 5, 6].map((i) => `https://rpc${i}testnet.qie.digital/`);

export function chainConfig(network: Network = (process.env.QIE_NETWORK as Network) || "mainnet"): ChainConfig {
  const envRpcs = [process.env.QIE_RPC_URL, ...(process.env.QIE_RPC_FALLBACKS?.split(",") ?? [])]
    .map((s) => s?.trim())
    .filter((s): s is string => !!s);
  if (network === "local") {
    // A local Hardhat/Anvil node, for end-to-end tests of the contracts + monitor loop.
    return {
      network,
      chainId: Number(process.env.QIE_CHAIN_ID || 31337),
      rpcUrls: envRpcs.length ? envRpcs : ["http://127.0.0.1:8545"],
      explorer: "http://localhost",
      nativeSymbol: "ETH",
      maxLogRange: 10_000,
      blockTimeSec: 1,
    };
  }
  if (network === "testnet") {
    return {
      network,
      chainId: 1983,
      rpcUrls: envRpcs.length ? envRpcs : TESTNET_RPCS,
      explorer: "https://testnet.qie.digital",
      nativeSymbol: "QIE",
      maxLogRange: 10_000,
      blockTimeSec: 2,
    };
  }
  return {
    network: "mainnet",
    chainId: 1990,
    rpcUrls: envRpcs.length ? envRpcs : MAINNET_RPCS,
    explorer: "https://mainnet.qie.digital",
    nativeSymbol: "QIEV3",
    maxLogRange: 10_000,
    blockTimeSec: 2,
  };
}

export const explorerTx = (c: ChainConfig, hash: string) => `${c.explorer}/tx/${hash}`;
export const explorerAddress = (c: ChainConfig, addr: string) => `${c.explorer}/address/${addr}`;
export const explorerBlock = (c: ChainConfig, n: number) => `${c.explorer}/block/${n}`;
