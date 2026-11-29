// Known signatures and addresses. Decoding is local and deterministic; an unknown
// selector stays raw (and can optionally be looked up, see signatures.ts).

import { keccak256, parseAbi, toBytes, toFunctionSelector, type Abi } from "viem";

export const EVENTS_ABI = parseAbi([
  // ERC-20 / ERC-721
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  // Ownership and roles
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
  "event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
  // Proxies (EIP-1967)
  "event Upgraded(address indexed implementation)",
  "event AdminChanged(address previousAdmin, address newAdmin)",
  "event BeaconUpgraded(address indexed beacon)",
  // Pausable
  "event Paused(address account)",
  "event Unpaused(address account)",
  // Wrapped native
  "event Deposit(address indexed dst, uint256 wad)",
  "event Withdrawal(address indexed src, uint256 wad)",
  // Uniswap V2 style pairs (QIEDEX)
  "event Sync(uint112 reserve0, uint112 reserve1)",
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  "event Mint(address indexed sender, uint256 amount0, uint256 amount1)",
  "event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to)",
  // Chainlink AggregatorV3 style feeds (QIE Oracle)
  "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)",
  "event NewRound(uint256 indexed roundId, address indexed startedBy, uint256 startedAt)",
  // Shadowfork's own contracts
  "event PolicyPublished(bytes32 indexed policyId, uint64 indexed version, bytes32 contentHash, string uri, address publisher)",
  "event Blocked(address indexed account, address indexed token, address indexed to, uint256 amount, bytes32 reason)",
  "event GuardPaused(address indexed account, address indexed by, bytes32 alertId)",
]);

export const FUNCTIONS_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function increaseAllowance(address spender, uint256 addedValue) returns (bool)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function mint(address to, uint256 amount)",
  "function burn(uint256 amount)",
  "function burnFrom(address account, uint256 amount)",
  "function transferOwnership(address newOwner)",
  "function renounceOwnership()",
  "function acceptOwnership()",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function upgradeTo(address newImplementation)",
  "function upgradeToAndCall(address newImplementation, bytes data) payable",
  "function changeAdmin(address newAdmin)",
  "function pause()",
  "function unpause()",
  "function deposit() payable",
  "function withdraw(uint256 wad)",
  "function multicall(bytes[] data) returns (bytes[])",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256, uint256, uint256)",
  "function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256, uint256)",
  "function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes data)",
  "function sync()",
  "function updateAnswer(int256 answer)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);

export const ALL_ABI: Abi = [...EVENTS_ABI, ...FUNCTIONS_ABI];

/** Functions that grant someone power over other people's funds or the contract itself.
 *  Selectors are derived from the signatures at load time, never hand-typed. */
const PRIVILEGED: { sig: string; why: string; weight: number }[] = [
  { sig: "mint(address,uint256)", why: "Supply can be inflated by a privileged caller", weight: 3 },
  { sig: "burnFrom(address,uint256)", why: "Tokens can be burned from other holders", weight: 1 },
  { sig: "upgradeTo(address)", why: "Logic can be replaced after deployment", weight: 3 },
  { sig: "upgradeToAndCall(address,bytes)", why: "Logic can be replaced after deployment", weight: 3 },
  { sig: "changeAdmin(address)", why: "Proxy admin can be reassigned", weight: 2 },
  { sig: "pause()", why: "Transfers or withdrawals can be frozen", weight: 1 },
  { sig: "blacklist(address)", why: "Individual holders can be frozen", weight: 2 },
  { sig: "addToBlacklist(address)", why: "Individual holders can be frozen", weight: 2 },
  { sig: "setFee(uint256)", why: "Fees can be changed by the owner", weight: 1 },
  { sig: "setTaxFee(uint256)", why: "Transfer tax can be changed by the owner", weight: 2 },
  { sig: "grantRole(bytes32,address)", why: "Roles can be granted to new accounts", weight: 1 },
  { sig: "transferOwnership(address)", why: "Ownership can be transferred", weight: 0 },
  { sig: "withdraw(address)", why: "Owner-style withdraw to an arbitrary address", weight: 1 },
  { sig: "emergencyWithdraw()", why: "Emergency drain path exists", weight: 2 },
  { sig: "updateAnswer(int256)", why: "Price answer can be written by a privileged account", weight: 1 },
  { sig: "setPrice(uint256)", why: "Price can be written by a privileged account", weight: 2 },
];

export const PRIVILEGED_SELECTORS: Record<string, { sig: string; why: string; weight: number }> = Object.fromEntries(
  PRIVILEGED.map((p) => [toFunctionSelector(`function ${p.sig}`), p]),
);

export const ROLE_NAMES: Record<string, string> = {
  ["0x" + "00".repeat(32)]: "DEFAULT_ADMIN_ROLE",
  ...Object.fromEntries(
    ["MINTER_ROLE", "PAUSER_ROLE", "UPGRADER_ROLE", "BURNER_ROLE", "OPERATOR_ROLE", "GUARDIAN_ROLE", "ADMIN_ROLE", "VAULT_ROLE", "BRIDGE_ROLE", "ORACLE_ROLE", "KEEPER_ROLE", "MANAGER_ROLE", "FREEZER_ROLE", "BLACKLISTER_ROLE"].map((r) => [
      keccak256(toBytes(r)),
      r,
    ]),
  ),
};

/** EIP-1967 storage slots. */
export const SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;

export const MAX_UINT256 = 2n ** 256n - 1n;

export type FeedInfo = { asset: string; symbol: string; address: `0x${string}` };

/** Official QIE Oracle feeds (docs.qie.digital, "Table of Assets -> Contract Mapping"). */
export const QIE_ORACLE_FEEDS: FeedInfo[] = [
  { asset: "Bitcoin", symbol: "BTC", address: "0x9E596d809a20A272c788726f592c0d1629755440" },
  { asset: "Ethereum", symbol: "ETH", address: "0x4bb7012Fbc79fE4Ae9B664228977b442b385500d" },
  { asset: "Ripple", symbol: "XRP", address: "0x804582B1f8Fea73919e7c737115009f668f97528" },
  { asset: "Solana", symbol: "SOL", address: "0xe86999c8e6C8eeF71bebd35286bCa674E0AD7b21" },
  { asset: "QIE", symbol: "QIE", address: "0x3Bc617cF3A4Bb77003e4c556B87b13D556903D17" },
  { asset: "Tether Gold", symbol: "XAUt", address: "0x9aD0199a67588ee293187d26bA1BE61cb07A214c" },
  { asset: "Binance Coin", symbol: "BNB", address: "0x775A56117Fdb8b31877E75Ceeb68C96765b031e6" },
];

const LABELS: Record<string, string> = Object.fromEntries(
  QIE_ORACLE_FEEDS.map((f) => [f.address.toLowerCase(), `QIE Oracle ${f.symbol}/USD`]),
);

export function labelFor(address?: string | null): string | undefined {
  if (!address) return undefined;
  return LABELS[address.toLowerCase()] ?? dynamicLabels.get(address.toLowerCase());
}

/** Labels learned at runtime (token symbols, pair names, registered contracts). */
export const dynamicLabels = new Map<string, string>();
export function setLabel(address: string, label: string) {
  dynamicLabels.set(address.toLowerCase(), label);
}
