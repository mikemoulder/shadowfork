// Contract risk scanner for deployed QIE contracts. Works from bytecode and live state, so
// it covers contracts with no verified source. Each finding cites the slot, call, selector or
// opcode it came from. It flags centralization and upgrade risk; it is not a full audit.

import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, toEventSelector, toFunctionSelector } from "viem";
import { ROLE_NAMES } from "./abi.ts";
import { PRIVILEGED_SELECTORS, SLOTS, labelFor } from "./abi.ts";
import { profile } from "./bytecode.ts";
import type { QieRpc } from "./rpc.ts";
import { lookupSignature } from "./signatures.ts";
import { readView } from "./tokens.ts";
import type { Evidence, Finding, ScanReport, Severity } from "./types.ts";

const ZERO_WORD = "0x" + "0".repeat(64);
const PENALTY: Record<Severity, number> = { critical: 40, high: 20, medium: 10, low: 4, info: 0 };

function wordToAddress(w?: string): string | undefined {
  if (!w || BigInt(w) === 0n) return undefined;
  return getAddress("0x" + w.slice(-40));
}

export async function scanContract(rpc: QieRpc, address: string, opts: { block?: number; resolveSignatures?: boolean } = {}): Promise<ScanReport> {
  const addr = getAddress(address);
  const block = opts.block ?? (await rpc.blockNumber());
  const code = await rpc.getCode(addr, block);
  const findings: Finding[] = [];
  const add = (severity: Severity, title: string, detail: string, evidence: Evidence[]) =>
    findings.push({ id: `S${findings.length + 1}`, severity, title, detail, evidence });

  const base: Pick<ScanReport, "address" | "chainId" | "block" | "scannedAt"> = {
    address: addr,
    chainId: rpc.config.chainId,
    block,
    scannedAt: Date.now(),
  };

  const prof = profile(code);
  if (prof.isEmpty) {
    add("info", "No contract code", "This address is an externally owned account (or a self-destructed contract) at this block.", [
      { kind: "call", address: addr, fn: "eth_getCode", block, result: "0x" },
    ]);
    return { ...base, kind: "eoa", codeSize: 0, selectors: [], dangerousOpcodes: {}, findings, score: 100, grade: "A" };
  }

  // ── Proxy detection ──
  let kind: ScanReport["kind"] = "contract";
  let implementation: string | undefined;
  let proxyAdmin: string | undefined;
  let logicCode = code;
  if (prof.minimalProxyTarget) {
    kind = "minimal-proxy";
    implementation = getAddress(prof.minimalProxyTarget);
  } else {
    const [impl, admin, beacon] = await Promise.all([
      rpc.getStorageAt(addr, SLOTS.implementation, block),
      rpc.getStorageAt(addr, SLOTS.admin, block),
      rpc.getStorageAt(addr, SLOTS.beacon, block),
    ]);
    implementation = wordToAddress(impl);
    proxyAdmin = wordToAddress(admin);
    if (implementation || wordToAddress(beacon)) {
      kind = "eip1967-proxy";
      add(
        "medium",
        "Upgradeable proxy",
        `Logic lives at ${implementation ?? "a beacon"} and can be replaced${proxyAdmin ? ` by admin ${proxyAdmin}` : ""}. Users trust whoever controls upgrades.`,
        [{ kind: "storage", address: addr, slot: SLOTS.implementation, block, value: impl }],
      );
      if (proxyAdmin) {
        const adminCode = await rpc.getCode(proxyAdmin, block);
        if (adminCode === "0x")
          add("high", "Proxy admin is a single key", `Upgrade admin ${proxyAdmin} is an EOA. One leaked key can replace the contract's logic.`, [
            { kind: "storage", address: addr, slot: SLOTS.admin, block, value: admin },
          ]);
      }
    }
  }
  if (implementation) logicCode = await rpc.getCode(implementation, block);
  const logic = implementation ? profile(logicCode) : prof;

  // ── Ownership ──
  let owner: string | undefined;
  let ownerKind: ScanReport["ownerKind"];
  const o = await readView<string>(rpc, addr, "owner", block);
  if (o) {
    owner = getAddress(o);
    if (BigInt(owner) === 0n) ownerKind = "renounced";
    else ownerKind = (await rpc.getCode(owner, block)) === "0x" ? "eoa" : "contract";
  }

  // ── Selectors and privileges ──
  const selectors: ScanReport["selectors"] = [];
  let privilegeWeight = 0;
  for (const s of logic.selectors) {
    const p = PRIVILEGED_SELECTORS[s];
    const signature = p?.sig ?? (opts.resolveSignatures ? await lookupSignature(s) : undefined);
    selectors.push({ selector: s, signature, privileged: !!p && p.weight > 0, why: p?.why });
    if (p && p.weight > 0) privilegeWeight += p.weight;
  }
  const privileged = selectors.filter((s) => s.privileged);
  if (privileged.length && ownerKind === "eoa") {
    add(
      privilegeWeight >= 3 ? "high" : "medium",
      "Privileged functions controlled by a single key",
      `Owner ${owner} is an EOA and the contract exposes ${privileged.map((p) => p.signature).join(", ")}. Move ownership to a multisig or timelock.`,
      [
        { kind: "call", address: addr, fn: "owner()", block, result: owner! },
        ...privileged.map((p): Evidence => ({ kind: "selector", address: implementation ?? addr, selector: p.selector, signature: p.signature! })),
      ],
    );
  } else if (privileged.length && ownerKind === "contract") {
    add("info", "Privileged functions behind a contract owner", `Owner ${owner} is a contract (likely a multisig or timelock). Verify its signers and delay.`, [
      { kind: "call", address: addr, fn: "owner()", block, result: owner! },
    ]);
  }
  if (ownerKind === "renounced") add("info", "Ownership renounced", "owner() returns the zero address. Owner-only functions can no longer be called.", [{ kind: "call", address: addr, fn: "owner()", block, result: owner! }]);
  for (const p of privileged.filter((p) => (PRIVILEGED_SELECTORS[p.selector]?.weight ?? 0) >= 2)) {
    add("low", `Exposes ${p.signature}`, p.why!, [{ kind: "selector", address: implementation ?? addr, selector: p.selector, signature: p.signature! }]);
  }

  // ── Role-based access control: who holds which role right now ──
  let roles: ScanReport["roles"];
  const hasRoleSel = toFunctionSelector("function hasRole(bytes32,address)");
  if (logic.selectors.includes(hasRoleSel)) {
    roles = await roleHolders(rpc, addr, block).catch(() => undefined);
    for (const r of roles?.holders ?? []) {
      if (r.kind !== "eoa") continue;
      const isAdmin = r.role === "DEFAULT_ADMIN_ROLE";
      const powerful = isAdmin || /MINTER|UPGRADER|PAUSER|BURNER/.test(r.role);
      if (!powerful) continue;
      add(
        isAdmin || (r.role === "MINTER_ROLE" && privileged.some((p) => p.signature?.startsWith("mint"))) ? "high" : "medium",
        `${r.role} held by a single key`,
        `${r.account} (an EOA) currently holds ${r.role}${isAdmin ? ", so it can grant every other role" : ""}. Confirmed with hasRole() at block ${block}; granted in deployment window starting block ${roles!.deploymentBlock}.`,
        [
          { kind: "call", address: addr, fn: `hasRole(${r.role}, ${r.account})`, block, result: "true" },
          ...(r.grantTx ? [{ kind: "tx" as const, hash: r.grantTx }] : []),
        ],
      );
    }
  }

  // ── Dangerous opcodes in the logic ──
  const dangerousOpcodes: Record<string, number> = {};
  for (const [op, pcs] of Object.entries(logic.opcodes)) dangerousOpcodes[op] = pcs.length;
  const ev = (op: string): Evidence => ({ kind: "bytecode", address: implementation ?? addr, pc: logic.opcodes[op]![0], opcode: op });
  if (logic.opcodes.SELFDESTRUCT) add("high", "Contains SELFDESTRUCT", "The code can destroy itself (behaviour after EIP-6780 depends on the chain's EVM version, which QIE does not document).", [ev("SELFDESTRUCT")]);
  if (logic.opcodes.CALLCODE) add("medium", "Contains CALLCODE", "Deprecated opcode that runs foreign code in this contract's storage.", [ev("CALLCODE")]);
  if (logic.opcodes.DELEGATECALL && kind === "contract") add("low", "Contains DELEGATECALL", "Runs external code in this contract's storage. Check that the target cannot be chosen by a caller.", [ev("DELEGATECALL")]);
  if (logic.opcodes.ORIGIN) add("low", "Reads tx.origin", "tx.origin checks can be bypassed through phishing contracts if used for authorization.", [ev("ORIGIN")]);

  // ── Token facts and pause state ──
  let token: ScanReport["token"];
  const [symbol, name, decimals, totalSupply, paused] = await Promise.all([
    readView<string>(rpc, addr, "symbol", block),
    readView<string>(rpc, addr, "name", block),
    readView<number>(rpc, addr, "decimals", block),
    readView<bigint>(rpc, addr, "totalSupply", block),
    readView<boolean>(rpc, addr, "paused", block),
  ]);
  if (symbol || totalSupply !== undefined) token = { symbol, name, decimals: decimals === undefined ? undefined : Number(decimals), totalSupply: totalSupply?.toString() };
  if (paused === true) add("medium", "Contract is currently paused", "paused() returns true.", [{ kind: "call", address: addr, fn: "paused()", block, result: "true" }]);

  const score = Math.max(0, 100 - findings.reduce((s, f) => s + PENALTY[f.severity], 0));
  const grade: ScanReport["grade"] = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  void labelFor;
  return {
    ...base,
    kind,
    codeSize: prof.size,
    implementation,
    proxyAdmin,
    owner,
    ownerKind,
    paused,
    token,
    roles,
    selectors,
    dangerousOpcodes,
    findings,
    score,
    grade,
  };
}

export { ZERO_WORD };

/** Binary-search the first block where `address` has code. Needs archive state (QIE public RPCs have it). */
export async function deploymentBlock(rpc: QieRpc, address: string, head: number): Promise<number | null> {
  if ((await rpc.getCode(address, head)) === "0x") return null;
  let lo = 0;
  let hi = head;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const code = await rpc.getCode(address, mid).catch(() => "0x");
    if (code !== "0x") hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const ROLE_GRANTED = toEventSelector("event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)");
const HAS_ROLE = parseAbi(["function hasRole(bytes32 role, address account) view returns (bool)"]);

/** Roles granted in the deployment window, filtered to those still held now (verified with hasRole). */
async function roleHolders(rpc: QieRpc, address: string, block: number) {
  const dep = await deploymentBlock(rpc, address, block);
  if (dep === null) return undefined;
  const logs = await rpc.getLogs({ address, topics: [ROLE_GRANTED], fromBlock: dep, toBlock: Math.min(block, dep + rpc.config.maxLogRange - 1) });
  const seen = new Map<string, { role: string; roleId: string; account: string; grantTx: string }>();
  for (const l of logs) {
    const roleId = l.topics[1];
    const account = getAddress("0x" + l.topics[2].slice(-40));
    seen.set(`${roleId}:${account}`, { roleId, role: ROLE_NAMES[roleId] ?? roleId.slice(0, 10), account, grantTx: l.transactionHash });
  }
  const holders = [];
  for (const h of seen.values()) {
    const data = encodeFunctionData({ abi: HAS_ROLE, functionName: "hasRole", args: [h.roleId as `0x${string}`, h.account as `0x${string}`] });
    const held = decodeFunctionResult({ abi: HAS_ROLE, functionName: "hasRole", data: (await rpc.ethCall(address, data, block)) as `0x${string}` });
    if (!held) continue;
    const kind: "eoa" | "contract" = (await rpc.getCode(h.account, block)) === "0x" ? "eoa" : "contract";
    holders.push({ ...h, kind });
  }
  return { deploymentBlock: dep, holders };
}
