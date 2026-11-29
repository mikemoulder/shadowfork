// Shared shapes between the engine, the API and the dashboard. JSON-safe: bigints are strings.

export type Severity = "critical" | "high" | "medium" | "low" | "info";

/** Every claim Shadowfork makes points at something a reader can check on-chain. */
export type Evidence =
  | { kind: "tx"; hash: string }
  | { kind: "frame"; path: string; hash: string }
  | { kind: "log"; hash: string; logIndex: number; address: string }
  | { kind: "storage"; address: string; slot: string; block: number | "latest"; value: string }
  | { kind: "call"; address: string; fn: string; block: number | "latest"; result: string }
  | { kind: "bytecode"; address: string; pc: number; opcode: string }
  | { kind: "selector"; address: string; selector: string; signature: string }
  | { kind: "oracle"; address: string; roundId: string; updatedAt: number; answer: string }
  | { kind: "policy"; policyId: string; version: number; contentHash: string; ruleId: string };

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  evidence: Evidence[];
}

export interface Frame {
  path: string; // "0", "0.1", "0.1.0" ...
  depth: number;
  type: string; // CALL, DELEGATECALL, STATICCALL, CREATE ...
  from: string;
  to?: string;
  toLabel?: string;
  value: string; // wei
  gasUsed: number;
  selector?: string;
  fn?: string;
  signature?: string;
  args?: { name: string; type: string; value: string }[];
  decodedBy: "abi" | "signature-db" | "unknown" | "none";
  error?: string;
  revertReason?: string;
  output?: string;
  children: Frame[];
}

export interface TokenTransfer {
  token: string;
  symbol?: string;
  decimals?: number;
  from: string;
  to: string;
  amount: string;
  formatted?: string;
  logIndex: number;
}

export interface DecodedLog {
  logIndex: number;
  address: string;
  addressLabel?: string;
  event?: string;
  args?: Record<string, string>;
  topic0?: string;
}

export interface StateChange {
  address: string;
  label?: string;
  balanceBefore?: string;
  balanceAfter?: string;
  storage: { slot: string; before: string; after: string }[];
  /** Post values are read at the end of the block. Exact when this tx is the last to touch the account. */
  postSource: "end-of-block";
}

export interface TxExplanation {
  hash: string;
  chainId: number;
  status: "success" | "reverted";
  block: number;
  timestamp: number;
  from: string;
  to: string | null;
  toLabel?: string;
  value: string;
  gasUsed: number;
  feeWei: string;
  txsInBlock: number;
  call: { selector?: string; fn?: string; signature?: string; decodedBy: string };
  tree: Frame | null;
  frameCount: number;
  maxDepth: number;
  transfers: TokenTransfer[];
  logs: DecodedLog[];
  stateChanges: StateChange[];
  findings: Finding[];
  narrative: { text: string; evidence: Evidence[] }[];
  capabilities: { callTracer: "ok" | "unsupported" | "error"; prestateTracer: "ok" | "unsupported" | "error" };
  source: "live" | "fixture";
  explorerUrl: string;
}

export interface ScanReport {
  address: string;
  chainId: number;
  block: number;
  scannedAt: number;
  kind: "eoa" | "contract" | "minimal-proxy" | "eip1967-proxy";
  codeSize: number;
  implementation?: string;
  proxyAdmin?: string;
  owner?: string;
  ownerKind?: "eoa" | "contract" | "renounced";
  paused?: boolean;
  token?: { symbol?: string; name?: string; decimals?: number; totalSupply?: string };
  /** AccessControl: roles granted in the deployment window that are still held (hasRole verified). */
  roles?: { deploymentBlock: number; holders: { role: string; roleId: string; account: string; kind: "eoa" | "contract"; grantTx: string }[] };
  selectors: { selector: string; signature?: string; privileged: boolean; why?: string }[];
  dangerousOpcodes: Record<string, number>;
  findings: Finding[];
  score: number; // 0 (worst) .. 100
  grade: "A" | "B" | "C" | "D" | "F";
}

export interface OracleStatus {
  symbol: string;
  asset: string;
  address: string;
  decimals: number;
  answer: string;
  price: number;
  roundId: string;
  updatedAt: number;
  ageSec: number;
  observedHeartbeatSec: number | null;
  updatesObserved: number;
  lastChangePct: number | null;
  status: "fresh" | "late" | "stale" | "unreadable";
  findings: Finding[];
}

export interface Alert {
  id: string;
  createdAt: number;
  severity: Severity;
  ruleId: string;
  policyId: string;
  policyVersion: number;
  policyHash: string;
  title: string;
  detail: string;
  contract: string;
  block: number;
  txHash?: string;
  evidence: Evidence[];
  actions: { action: string; status: "done" | "dry-run" | "skipped" | "failed"; detail?: string }[];
  dedupeKey: string;
}
