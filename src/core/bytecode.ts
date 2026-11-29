// A small EVM disassembler: enough to find dispatcher selectors and dangerous opcodes in
// deployed bytecode without needing verified source.

const OPCODES: Record<number, string> = {
  0x00: "STOP", 0x01: "ADD", 0x02: "MUL", 0x03: "SUB", 0x04: "DIV", 0x10: "LT", 0x11: "GT", 0x14: "EQ", 0x15: "ISZERO",
  0x16: "AND", 0x1c: "SHR", 0x20: "KECCAK256", 0x30: "ADDRESS", 0x31: "BALANCE", 0x32: "ORIGIN", 0x33: "CALLER",
  0x34: "CALLVALUE", 0x35: "CALLDATALOAD", 0x36: "CALLDATASIZE", 0x37: "CALLDATACOPY", 0x3b: "EXTCODESIZE",
  0x3d: "RETURNDATASIZE", 0x3e: "RETURNDATACOPY", 0x3f: "EXTCODEHASH", 0x40: "BLOCKHASH", 0x42: "TIMESTAMP",
  0x47: "SELFBALANCE", 0x50: "POP", 0x51: "MLOAD", 0x52: "MSTORE", 0x54: "SLOAD", 0x55: "SSTORE", 0x56: "JUMP",
  0x57: "JUMPI", 0x5b: "JUMPDEST", 0x5c: "TLOAD", 0x5d: "TSTORE", 0x5f: "PUSH0", 0xa0: "LOG0", 0xa1: "LOG1",
  0xa2: "LOG2", 0xa3: "LOG3", 0xa4: "LOG4", 0xf0: "CREATE", 0xf1: "CALL", 0xf2: "CALLCODE", 0xf3: "RETURN",
  0xf4: "DELEGATECALL", 0xf5: "CREATE2", 0xfa: "STATICCALL", 0xfd: "REVERT", 0xfe: "INVALID", 0xff: "SELFDESTRUCT",
};

export interface Instruction {
  pc: number;
  op: number;
  name: string;
  push?: string;
}

export function disassemble(code: string): Instruction[] {
  const bytes = hexToBytes(code);
  const out: Instruction[] = [];
  // Solidity appends CBOR metadata; its length is the last two bytes. Skip it so random
  // metadata bytes are not misread as opcodes.
  let end = bytes.length;
  if (bytes.length > 2) {
    const metaLen = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
    if (metaLen + 2 < bytes.length && bytes[bytes.length - 2 - metaLen] === 0xa2) end = bytes.length - 2 - metaLen;
  }
  for (let pc = 0; pc < end; pc++) {
    const op = bytes[pc];
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      const data = bytes.slice(pc + 1, pc + 1 + n);
      out.push({ pc, op, name: `PUSH${n}`, push: "0x" + Buffer.from(data).toString("hex") });
      pc += n;
    } else if (op >= 0x80 && op <= 0x8f) out.push({ pc, op, name: `DUP${op - 0x7f}` });
    else if (op >= 0x90 && op <= 0x9f) out.push({ pc, op, name: `SWAP${op - 0x8f}` });
    else out.push({ pc, op, name: OPCODES[op] ?? `0x${op.toString(16)}` });
  }
  return out;
}

export interface BytecodeProfile {
  size: number;
  selectors: string[];
  opcodes: Record<string, number[]>; // dangerous opcode -> pcs
  minimalProxyTarget?: string;
  isEmpty: boolean;
}

const WATCHED = new Set(["SELFDESTRUCT", "DELEGATECALL", "CALLCODE", "CREATE", "CREATE2", "ORIGIN", "SSTORE", "CALL"]);

export function profile(code: string): BytecodeProfile {
  const clean = code.toLowerCase();
  if (!clean || clean === "0x") return { size: 0, selectors: [], opcodes: {}, isEmpty: true };

  // EIP-1167 minimal proxy: 363d3d373d3d3d363d73<20 bytes>5af43d82803e903d91602b57fd5bf3
  const m = clean.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/);
  const ins = disassemble(clean);
  const selectors = new Set<string>();
  const opcodes: Record<string, number[]> = {};
  for (let i = 0; i < ins.length; i++) {
    const x = ins[i];
    if (WATCHED.has(x.name)) (opcodes[x.name] ??= []).push(x.pc);
    // Dispatcher pattern: PUSH4 <selector> followed by EQ (possibly after a DUP).
    if (x.name === "PUSH4" && x.push) {
      const next = ins[i + 1]?.name;
      const next2 = ins[i + 2]?.name;
      if (next === "EQ" || (next?.startsWith("DUP") && next2 === "EQ") || next === "GT" || next === "LT") selectors.add(x.push);
    }
  }
  return {
    size: (clean.length - 2) / 2,
    selectors: [...selectors].filter((s) => s !== "0xffffffff"),
    opcodes,
    minimalProxyTarget: m ? "0x" + m[1] : undefined,
    isEmpty: false,
  };
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(h.length % 2 ? "0" + h : h, "hex"));
}
