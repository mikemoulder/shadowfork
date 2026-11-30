// Invariant fuzzing on a fork of QIE mainnet. ERC-20 profile.
//
// The actors are real holders (from the token's recent Transfer logs) plus two fresh accounts, with
// their real balances. Random sequences of transfer / approve / transferFrom run on a fork, each
// sequence from the same block, and after every step the token's invariants are checked:
//
//   supply      totalSupply never changes (no mint or burn in the sequence)
//   conserved   the actors' balances move by exactly the amount, and their sum is unchanged
//   liveness    a transfer within balance (and allowance) succeeds; one beyond it reverts
//   allowance   transferFrom spends exactly the amount from the spender's allowance (unless unlimited)
//   events      every successful move emits Transfer(from, to, amount)
//   inherited   (candidate code only) it reads the same supply and balances as the deployed code
//               from the same state: a storage-layout shift shows up here before any transfer
//
// The same run can target the deployed code or candidate bytecode installed at the address, so an
// upgrade is fuzzed against the state it will inherit. Seeded: a violation reproduces with its seed.

import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { decodeFunctionResult, encodeFunctionData, parseAbi, toEventSelector } from "viem";
import type { QieRpc } from "../core/rpc.ts";
import { tokenMeta } from "../core/tokens.ts";
import { Fork } from "./engine.ts";

const ERC20 = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
]);
const TRANSFER = toEventSelector("event Transfer(address indexed from, address indexed to, uint256 value)");
const MAX = 2n ** 256n - 1n;

type Op = { kind: "transfer"; from: string; to: string; amount: bigint } | { kind: "approve"; owner: string; spender: string; amount: bigint } | { kind: "transferFrom"; spender: string; from: string; to: string; amount: bigint };

export interface Violation {
  invariant: "inherited" | "supply" | "conserved" | "liveness" | "allowance" | "events";
  step: number;
  op: string;
  detail: string;
}
export interface FuzzReport {
  token: string;
  symbol?: string;
  codeUnderTest: "deployed" | "candidate";
  block: number;
  seed: number;
  sequences: number;
  stepsRun: number;
  actors: string[];
  violations: (Violation & { sequence: number })[];
  invariants: Record<Violation["invariant"], "held" | "broken">;
  ms: number;
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

async function holders(rpc: QieRpc, token: string, head: number, want: number): Promise<string[]> {
  const logs = await rpc.getLogs({ address: token, topics: [TRANSFER], fromBlock: Math.max(0, head - 20_000), toBlock: head });
  const count = new Map<string, number>();
  for (const l of logs) for (const t of [l.topics[1], l.topics[2]]) {
    const a = "0x" + t.slice(-40);
    if (/^0x0{40}$/.test(a)) continue;
    count.set(a, (count.get(a) ?? 0) + 1);
  }
  // Only accounts that can sign: a contract cannot be the sender of a transaction (EIP-3607).
  const out: string[] = [];
  for (const [a] of [...count.entries()].sort((x, y) => y[1] - x[1])) {
    if (out.length >= want) break;
    if ((await rpc.getCode(a, head)) === "0x") out.push(a);
  }
  return out;
}

function describe(op: Op) {
  const s = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  if (op.kind === "transfer") return `transfer(${s(op.to)}, ${op.amount}) from ${s(op.from)}`;
  if (op.kind === "approve") return `approve(${s(op.spender)}, ${op.amount === MAX ? "max" : op.amount}) by ${s(op.owner)}`;
  return `transferFrom(${s(op.from)}, ${s(op.to)}, ${op.amount}) by ${s(op.spender)}`;
}

export async function fuzzToken(rpc: QieRpc, token: string, opts: { candidateRuntime?: string; sequences?: number; steps?: number; seed?: number; block?: number } = {}): Promise<FuzzReport> {
  const t0 = Date.now();
  const head = opts.block ?? (await rpc.blockNumber());
  const seed = opts.seed ?? Math.floor(Math.random() * 1e9);
  const sequences = opts.sequences ?? 8;
  const steps = opts.steps ?? 12;
  const meta = await tokenMeta(rpc, token);
  const real = await holders(rpc, token, head, 6);
  const actors = [...real, "0x00000000000000000000000000000000000f0221", "0x00000000000000000000000000000000000f0222"].map((a) => a.toLowerCase());
  const violations: FuzzReport["violations"] = [];
  let stepsRun = 0;

  for (let q = 0; q < sequences; q++) {
    const rand = rng(seed + q * 7919);
    const fork = new Fork(rpc, head);
    // Every actor can pay for gas; candidate code, if any, replaces the token's code.
    await fork.applyOverrides(Object.fromEntries(actors.map((a) => [a, { balance: "0x" + (10n ** 24n).toString(16) }])));
    if (opts.candidateRuntime) {
      const A = createAddressFromString(token as `0x${string}`);
      await fork.state.getAccount(A);
      await fork.state.putCode(A, hexToBytes(opts.candidateRuntime as `0x${string}`));
    }
    const header = await fork.header(head, { zeroBaseFee: true });
    const call = async (from: string, data: `0x${string}`) => fork.run(await fork.unsignedTx({ from, to: token, data, gas: "0x2dc6c0" }, header), header, { unsigned: true });
    const read = async <T>(fn: "totalSupply" | "balanceOf" | "allowance", args: unknown[] = []) => {
      const r = await call(actors[0], encodeFunctionData({ abi: ERC20, functionName: fn, args: args as never }));
      return decodeFunctionResult({ abi: ERC20, functionName: fn, data: r.returnValue as `0x${string}` }) as T;
    };
    const supply0 = await read<bigint>("totalSupply");
    if (opts.candidateRuntime && q === 0) {
      // Same state, deployed code: what the candidate should see.
      const ref = new Fork(rpc, head);
      const refHeader = await ref.header(head, { zeroBaseFee: true });
      const refRead = async (fn: "totalSupply" | "balanceOf", args: unknown[] = []) => {
        const r = await ref.run(await ref.unsignedTx({ from: actors[actors.length - 1], to: token, data: encodeFunctionData({ abi: ERC20, functionName: fn, args: args as never }) }, refHeader), refHeader, { unsigned: true });
        return decodeFunctionResult({ abi: ERC20, functionName: fn, data: r.returnValue as `0x${string}` }) as bigint;
      };
      const refSupply = await refRead("totalSupply");
      if (refSupply !== supply0) violations.push({ sequence: q, invariant: "inherited", step: -1, op: "totalSupply()", detail: `the candidate reads totalSupply ${supply0}; the deployed code reads ${refSupply} from the same state` });
      for (const a of actors.slice(0, 3)) {
        const mine = await read<bigint>("balanceOf", [a]);
        const theirs = await refRead("balanceOf", [a]);
        if (mine !== theirs) violations.push({ sequence: q, invariant: "inherited", step: -1, op: `balanceOf(${a.slice(0, 8)}…)`, detail: `the candidate reads ${mine}; the deployed code reads ${theirs}` });
      }
    }
    const bal = new Map<string, bigint>();
    for (const a of actors) bal.set(a, await read<bigint>("balanceOf", [a]));
    const sum0 = [...bal.values()].reduce((x, y) => x + y, 0n);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const granted: { owner: string; spender: string }[] = [];
    const amountFor = (max: bigint) => {
      const r = rand();
      if (max === 0n || r < 0.15) return max + 1n + BigInt(Math.floor(rand() * 1000)); // beyond balance: must revert
      if (r < 0.25) return max; // exactly all of it
      return (max * BigInt(Math.floor(rand() * 1000))) / 1000n;
    };

    for (let i = 0; i < steps; i++) {
      stepsRun++;
      const k = rand();
      let op: Op;
      if (k < 0.45) {
        const from = pick(actors);
        op = { kind: "transfer", from, to: pick(actors.filter((a) => a !== from)), amount: amountFor(bal.get(from)!) };
      } else if (k < 0.7) {
        const owner = pick(actors);
        op = { kind: "approve", owner, spender: pick(actors.filter((a) => a !== owner)), amount: rand() < 0.3 ? MAX : amountFor(bal.get(owner)!) };
      } else {
        // Mostly spend an allowance granted earlier in this sequence: that is where transferFrom bugs live.
        const g = granted.length && rand() < 0.8 ? pick(granted) : null;
        const spender = g?.spender ?? pick(actors);
        const from = g?.owner ?? pick(actors.filter((a) => a !== spender));
        const to = pick(actors.filter((a) => a !== from));
        const allowance = await read<bigint>("allowance", [from, spender]);
        const cap = allowance < bal.get(from)! ? allowance : bal.get(from)!;
        op = { kind: "transferFrom", spender, from, to, amount: amountFor(cap) };
      }
      const label = describe(op);
      const flag = (invariant: Violation["invariant"], detail: string) => violations.push({ sequence: q, invariant, step: i, op: label, detail });

      if (op.kind === "approve") {
        const r = await call(op.owner, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [op.spender as `0x${string}`, op.amount] }));
        if (r.status !== "success") flag("liveness", `approve reverted: ${r.revertReason ?? r.error}`);
        else if (op.amount > 0n) granted.push({ owner: op.owner, spender: op.spender });
        else if ((await read<bigint>("allowance", [op.owner, op.spender])) !== op.amount) flag("allowance", "allowance after approve is not the approved amount");
        continue;
      }
      const from = op.from;
      const to = op.to;
      const sender = op.kind === "transfer" ? op.from : op.spender;
      const allowanceBefore = op.kind === "transferFrom" ? await read<bigint>("allowance", [from, sender]) : MAX;
      const shouldWork = op.amount <= bal.get(from)! && op.amount <= allowanceBefore;
      const data = op.kind === "transfer" ? encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [to as `0x${string}`, op.amount] }) : encodeFunctionData({ abi: ERC20, functionName: "transferFrom", args: [from as `0x${string}`, to as `0x${string}`, op.amount] });
      const r = await call(sender, data);
      const ok = r.status === "success";
      if (ok !== shouldWork) flag("liveness", shouldWork ? `a move within balance and allowance reverted: ${r.revertReason ?? r.error ?? "no reason"}` : "a move beyond balance or allowance succeeded");
      const fromAfter = await read<bigint>("balanceOf", [from]);
      const toAfter = await read<bigint>("balanceOf", [to]);
      const moved = ok ? op.amount : 0n;
      if (fromAfter !== bal.get(from)! - moved || toAfter !== bal.get(to)! + moved) flag("conserved", `balances moved by ${bal.get(from)! - fromAfter} out and ${toAfter - bal.get(to)!} in for an amount of ${moved}`);
      bal.set(from, fromAfter);
      bal.set(to, toAfter);
      if (ok && op.kind === "transferFrom" && allowanceBefore !== MAX) {
        const after = await read<bigint>("allowance", [from, sender]);
        if (after !== allowanceBefore - op.amount) flag("allowance", `allowance went from ${allowanceBefore} to ${after}, expected ${allowanceBefore - op.amount}`);
      }
      if (ok && op.amount > 0n && !r.logs.some((l) => l.topics[0] === TRANSFER && BigInt(l.data) === op.amount && "0x" + l.topics[1].slice(-40) === from && "0x" + l.topics[2].slice(-40) === to)) flag("events", "no Transfer event with the exact from, to and amount");
      if ((await read<bigint>("totalSupply")) !== supply0) flag("supply", "totalSupply changed during transfers");
      if ([...bal.values()].reduce((x, y) => x + y, 0n) !== sum0) flag("conserved", "the actors' total balance changed");
      if (violations.some((v) => v.sequence === q && v.step >= 0)) break; // keep the shortest failing sequence
    }
  }
  const inv = (k: Violation["invariant"]) => (violations.some((v) => v.invariant === k) ? "broken" : "held") as "held" | "broken";
  return {
    token,
    symbol: meta.symbol,
    codeUnderTest: opts.candidateRuntime ? "candidate" : "deployed",
    block: head,
    seed,
    sequences,
    stepsRun,
    actors,
    violations,
    invariants: { inherited: opts.candidateRuntime ? inv("inherited") : "held", supply: inv("supply"), conserved: inv("conserved"), liveness: inv("liveness"), allowance: inv("allowance"), events: inv("events") },
    ms: Date.now() - t0,
  };
}
