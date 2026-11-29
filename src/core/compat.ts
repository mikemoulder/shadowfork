// QIE EVM compatibility preflight.
//
// Probed live on 2026-11-29 with eth_call deploy-simulations (no `to`):
//   PUSH0 (Shanghai)                     -> supported
//   BASEFEE (London)                     -> supported
//   TSTORE / TLOAD / MCOPY / BLOBBASEFEE -> "invalid opcode: opcode 0x5d not defined"
// So QIE mainnet is a Shanghai-level EVM. solc >= 0.8.25 targets Cancun by default and
// OpenZeppelin 5.x emits MCOPY under Cancun, so a default build can deploy and then revert
// at runtime on QIE. This module finds those opcodes in creation or runtime bytecode.

import { disassemble } from "./bytecode.ts";
import type { QieRpc } from "./rpc.ts";

export const CANCUN_ONLY: Record<number, { name: string; eip: string }> = {
  0x5c: { name: "TLOAD", eip: "EIP-1153 transient storage" },
  0x5d: { name: "TSTORE", eip: "EIP-1153 transient storage" },
  0x5e: { name: "MCOPY", eip: "EIP-5656 memory copy" },
  0x49: { name: "BLOBHASH", eip: "EIP-4844 blobs" },
  0x4a: { name: "BLOBBASEFEE", eip: "EIP-7516 blob base fee" },
};

export interface CompatIssue {
  opcode: string;
  eip: string;
  pcs: number[];
}

export interface CompatReport {
  target: string; // "shanghai"
  ok: boolean;
  issues: CompatIssue[];
  bytes: number;
  hint?: string;
}

export function checkBytecode(code: string): CompatReport {
  const found = new Map<number, number[]>();
  for (const ins of disassemble(code)) {
    if (CANCUN_ONLY[ins.op]) (found.get(ins.op) ?? found.set(ins.op, []).get(ins.op)!).push(ins.pc);
  }
  const issues = [...found.entries()].map(([op, pcs]) => ({ opcode: CANCUN_ONLY[op].name, eip: CANCUN_ONLY[op].eip, pcs }));
  return {
    target: "shanghai",
    ok: issues.length === 0,
    issues,
    bytes: (code.length - 2) / 2,
    hint: issues.length ? 'Recompile with evmVersion "shanghai" (Hardhat: solidity.settings.evmVersion, Foundry: evm_version = "shanghai").' : undefined,
  };
}

/** Ask the live node, rather than trusting our table: does this opcode execute? */
export async function probeOpcodes(rpc: QieRpc) {
  const probes: [string, string][] = [
    ["PUSH0", "0x5f5ff3"],
    ["BASEFEE", "0x4860005260206000f3"],
    ["TSTORE/TLOAD", "0x60015f5d5f5cf3"],
    ["MCOPY", "0x602060005f5e60205ff3"],
    ["BLOBBASEFEE", "0x4a60005260206000f3"],
  ];
  const out: { opcode: string; supported: boolean; detail?: string }[] = [];
  for (const [name, data] of probes) {
    try {
      await rpc.call("eth_call", [{ data }, "latest"]);
      out.push({ opcode: name, supported: true });
    } catch (e) {
      out.push({ opcode: name, supported: false, detail: (e as Error).message });
    }
  }
  return out;
}

/**
 * Live deploy dry-run: eth_call with the creation code and no `to` runs the constructor
 * against current QIE mainnet state, without signing or spending gas. Returns the runtime
 * code size on success, or the node's error (e.g. "invalid opcode: opcode 0x5e not defined").
 */
export async function simulateDeploy(rpc: QieRpc, creationCode: string, from?: string) {
  try {
    const runtime = await rpc.call<string>("eth_call", [{ data: creationCode, ...(from ? { from } : {}) }, "latest"]);
    const gas = await rpc.call<string>("eth_estimateGas", [{ data: creationCode, ...(from ? { from } : {}) }]).catch(() => null);
    return { ok: runtime !== "0x", runtimeBytes: (runtime.length - 2) / 2, gasEstimate: gas ? Number(gas) : null, error: runtime === "0x" ? "constructor returned no code" : undefined };
  } catch (e) {
    return { ok: false, runtimeBytes: 0, gasEstimate: null, error: (e as Error).message };
  }
}
