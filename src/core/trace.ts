// Transaction explainer: turns a mined QIE transaction into a decoded call tree, token flows,
// a state diff and findings, every one of which cites a frame, log or storage slot.
//
// Built on what the QIE node actually exposes (recon/spike-log.md):
//   debug_traceTransaction callTracer   -> call tree
//   debug_traceTransaction prestateTracer (no diffMode on QIE) -> state *before* the tx
//   eth_getStorageAt / eth_getBalance at the tx's block        -> state at end of block

import { decodeAbiParameters, decodeEventLog, decodeFunctionData } from "viem";
import { EVENTS_ABI, MAX_UINT256, ROLE_NAMES, labelFor, setLabel } from "./abi.ts";
import { verifiedContract } from "./explorer.ts";
import { explorerTx } from "./chain.ts";
import { RpcError, type CallFrame, type QieRpc, type RawLog } from "./rpc.ts";
import { decodeCall } from "./signatures.ts";
import { formatUnits, tokenMeta } from "./tokens.ts";
import type { DecodedLog, Evidence, Finding, Frame, StateChange, TokenTransfer, TxExplanation } from "./types.ts";

const ZERO = "0x0000000000000000000000000000000000000000";

export function decodeRevert(output?: string): string | undefined {
  if (!output || output === "0x") return undefined;
  try {
    if (output.startsWith("0x08c379a0")) {
      return decodeAbiParameters([{ type: "string" }], ("0x" + output.slice(10)) as `0x${string}`)[0];
    }
    if (output.startsWith("0x4e487b71")) {
      const code = decodeAbiParameters([{ type: "uint256" }], ("0x" + output.slice(10)) as `0x${string}`)[0];
      const PANICS: Record<string, string> = {
        "1": "assertion failed", "17": "arithmetic overflow/underflow", "18": "division by zero",
        "33": "invalid enum value", "34": "bad storage encoding", "49": "pop on empty array",
        "50": "array index out of bounds", "65": "out of memory", "81": "call to uninitialized function",
      };
      return `Panic(0x${code.toString(16)}): ${PANICS[code.toString()] ?? "unknown panic"}`;
    }
    return `custom error ${output.slice(0, 10)}`;
  } catch {
    return undefined;
  }
}

function stringify(v: unknown): string {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return "[" + v.map(stringify).join(", ") + "]";
  return String(v);
}

export async function buildFrame(f: CallFrame, path: string, depth: number): Promise<Frame> {
  const [verified, generic] = await Promise.all([verifiedContract(f.to), decodeCall(f.input)]);
  let dec = generic;
  if (verified && (generic.source !== "abi") && f.input && f.input.length >= 10) {
    // The explorer's verified ABI for this exact contract beats a generic signature lookup.
    try {
      const d = decodeFunctionData({ abi: verified.abi, data: f.input as `0x${string}` });
      const item = (verified.abi as { type: string; name?: string; inputs?: { name?: string; type: string }[] }[]).find((x) => x.type === "function" && x.name === d.functionName);
      dec = {
        selector: f.input.slice(0, 10),
        name: d.functionName,
        signature: `${d.functionName}(${(item?.inputs ?? []).map((i) => i.type).join(",")})`,
        args: (item?.inputs ?? []).map((inp, i) => ({ name: inp.name || `arg${i}`, type: inp.type, value: (d.args as unknown[])?.[i] })),
        source: "abi",
      };
    } catch {
      /* not decodable with this ABI (e.g. proxy fallback) */
    }
  }
  if (verified && f.to && !labelFor(f.to)) setLabel(f.to, verified.name);
  const children = await Promise.all((f.calls ?? []).map((c, i) => buildFrame(c, `${path}.${i}`, depth + 1)));
  return {
    path,
    depth,
    type: f.type,
    from: f.from,
    to: f.to,
    toLabel: labelFor(f.to),
    value: BigInt(f.value ?? "0x0").toString(),
    gasUsed: Number(f.gasUsed ?? 0),
    selector: dec.selector === "0x" ? undefined : dec.selector,
    fn: dec.name,
    signature: dec.signature,
    args: dec.args?.map((a) => ({ name: a.name, type: a.type, value: stringify(a.value) })),
    decodedBy: dec.source,
    error: f.error,
    revertReason: f.revertReason ?? (f.error ? decodeRevert(f.output) : undefined),
    output: f.output && f.output.length > 200 ? f.output.slice(0, 200) + "..." : f.output,
    children,
  };
}

function walk(f: Frame, visit: (f: Frame) => void) {
  visit(f);
  f.children.forEach((c) => walk(c, visit));
}

export function decodeLog(l: { address: string; topics: string[]; data: string }, logIndex: number): DecodedLog {
  try {
    const ev = decodeEventLog({ abi: EVENTS_ABI, topics: l.topics as [`0x${string}`], data: l.data as `0x${string}` });
    const args = Object.fromEntries(Object.entries((ev.args ?? {}) as Record<string, unknown>).map(([k, v]) => [k, stringify(v)]));
    return { logIndex, address: l.address.toLowerCase(), addressLabel: labelFor(l.address), event: ev.eventName, args };
  } catch {
    return { logIndex, address: l.address.toLowerCase(), addressLabel: labelFor(l.address), topic0: l.topics[0] };
  }
}

export async function explainTransaction(rpc: QieRpc, hash: string): Promise<TxExplanation> {
  const [tx, receipt] = await Promise.all([rpc.getTransaction(hash), rpc.getReceipt(hash)]);
  if (!tx) throw new RpcError(`transaction ${hash} not found on chain ${rpc.config.chainId}`, 404);
  if (!receipt || !tx.blockNumber) throw new RpcError(`transaction ${hash} is not mined yet`, 409);
  const blockN = Number(receipt.blockNumber);
  const block = await rpc.getBlock(blockN, false);

  const capabilities: TxExplanation["capabilities"] = { callTracer: "ok", prestateTracer: "ok" };
  let rawTree: CallFrame | null = null;
  let pre: Record<string, { balance?: string; storage?: Record<string, string> }> = {};
  const [treeRes, preRes] = await Promise.allSettled([rpc.traceCall(hash), rpc.tracePrestateDiff(hash)]);
  if (treeRes.status === "fulfilled") rawTree = treeRes.value;
  else capabilities.callTracer = rpc.unsupported.has("debug_traceTransaction") ? "unsupported" : "error";
  if (preRes.status === "fulfilled") {
    // QIE ignores diffMode and returns the plain prestate map. Accept both shapes.
    const v = preRes.value as unknown as Record<string, unknown>;
    pre = (v.pre as typeof pre) ?? (v as typeof pre);
  } else capabilities.prestateTracer = rpc.unsupported.has("debug_traceTransaction") ? "unsupported" : "error";

  const tree = rawTree ? await buildFrame(rawTree, "0", 0) : null;
  let frameCount = 0;
  let maxDepth = 0;
  if (tree) walk(tree, (f) => { frameCount++; maxDepth = Math.max(maxDepth, f.depth); });

  // ── Logs and token flows (from the receipt: QIE's callTracer ignores withLog) ──
  const logs = receipt.logs.map((l: RawLog) => decodeLog(l, Number(l.logIndex)));
  const transfers: TokenTransfer[] = [];
  for (const l of logs) {
    if (l.event === "Transfer" && l.args && "value" in l.args) {
      const meta = await tokenMeta(rpc, l.address);
      transfers.push({
        token: l.address,
        symbol: meta.symbol,
        decimals: meta.decimals,
        from: l.args.from,
        to: l.args.to,
        amount: l.args.value,
        formatted: meta.decimals !== undefined ? formatUnits(BigInt(l.args.value), meta.decimals) : undefined,
        logIndex: l.logIndex,
      });
    }
  }

  // ── State diff: prestate (before tx) vs end-of-block ──
  const stateChanges: StateChange[] = [];
  const accounts = Object.keys(pre).slice(0, 25);
  await Promise.all(
    accounts.map(async (addr) => {
      const p = pre[addr];
      const slots = Object.keys(p.storage ?? {}).slice(0, 40);
      const [balAfter, ...after] = await Promise.all([
        rpc.getBalance(addr, blockN).catch(() => undefined),
        ...slots.map((s) => rpc.getStorageAt(addr, s, blockN).catch(() => undefined)),
      ]);
      const storage = slots
        .map((slot, i) => ({ slot, before: normWord(p.storage![slot]), after: normWord(after[i] as string | undefined) }))
        .filter((s) => s.after !== undefined && s.before !== s.after) as StateChange["storage"];
      const balBefore = p.balance !== undefined ? BigInt(p.balance).toString() : undefined;
      const balA = balAfter !== undefined ? (balAfter as bigint).toString() : undefined;
      if (storage.length || (balBefore !== undefined && balA !== undefined && balBefore !== balA)) {
        stateChanges.push({ address: addr, label: labelFor(addr), balanceBefore: balBefore, balanceAfter: balA, storage, postSource: "end-of-block" });
      }
    }),
  );

  const status = receipt.status === "0x1" ? "success" : "reverted";
  const findings = await txFindings({ hash, tree, logs, transfers, status, rpc });
  const toLabel = labelFor(tx.to);
  const gasUsed = Number(receipt.gasUsed);
  const feeWei = (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? "0x0")).toString();

  const exp: TxExplanation = {
    hash,
    chainId: rpc.config.chainId,
    status,
    block: blockN,
    timestamp: block ? Number(block.timestamp) : 0,
    from: tx.from,
    to: tx.to,
    toLabel,
    value: BigInt(tx.value).toString(),
    gasUsed,
    feeWei,
    txsInBlock: block?.transactions.length ?? 0,
    call: { selector: tree?.selector, fn: tree?.fn, signature: tree?.signature, decodedBy: tree?.decodedBy ?? "none" },
    tree,
    frameCount,
    maxDepth,
    transfers,
    logs,
    stateChanges,
    findings,
    narrative: [],
    capabilities,
    source: rpc.lastSource,
    explorerUrl: explorerTx(rpc.config, hash),
  };
  exp.narrative = narrate(exp);
  return exp;
}

function normWord(v?: string): string | undefined {
  if (v === undefined) return undefined;
  return "0x" + BigInt(v).toString(16).padStart(64, "0");
}

async function txFindings(x: {
  hash: string;
  tree: Frame | null;
  logs: DecodedLog[];
  transfers: TokenTransfer[];
  status: string;
  rpc: QieRpc;
}): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (f: Omit<Finding, "id">) => out.push({ ...f, id: `F${out.length + 1}` });
  const logEv = (l: DecodedLog): Evidence => ({ kind: "log", hash: x.hash, logIndex: l.logIndex, address: l.address });

  if (x.status === "reverted" && x.tree) {
    add({
      severity: "info",
      title: "Transaction reverted",
      detail: x.tree.revertReason ? `Revert reason: ${x.tree.revertReason}` : `Top-level error: ${x.tree.error ?? "unknown"}`,
      evidence: [{ kind: "frame", path: "0", hash: x.hash }],
    });
  }

  for (const l of x.logs) {
    if (!l.event || !l.args) continue;
    if (l.event === "OwnershipTransferred") {
      const renounced = l.args.newOwner?.toLowerCase() === ZERO;
      add({
        severity: renounced ? "medium" : "high",
        title: renounced ? "Ownership renounced" : "Ownership transferred",
        detail: `${l.addressLabel ?? l.address}: ${l.args.previousOwner} -> ${l.args.newOwner}`,
        evidence: [logEv(l)],
      });
    } else if (l.event === "RoleGranted" || l.event === "RoleRevoked") {
      const role = ROLE_NAMES[l.args.role] ?? l.args.role.slice(0, 10);
      add({
        severity: role === "DEFAULT_ADMIN_ROLE" ? "high" : "medium",
        title: `${role} ${l.event === "RoleGranted" ? "granted" : "revoked"}`,
        detail: `${l.addressLabel ?? l.address}: account ${l.args.account}, by ${l.args.sender}`,
        evidence: [logEv(l)],
      });
    } else if (l.event === "Upgraded" || l.event === "AdminChanged" || l.event === "BeaconUpgraded") {
      add({
        severity: "high",
        title: l.event === "Upgraded" ? "Proxy implementation upgraded" : `Proxy ${l.event}`,
        detail: `${l.addressLabel ?? l.address}: ${JSON.stringify(l.args)}`,
        evidence: [logEv(l)],
      });
    } else if (l.event === "Approval" && l.args.value && BigInt(l.args.value) >= MAX_UINT256 / 2n) {
      add({
        severity: "medium",
        title: "Unlimited token approval",
        detail: `${l.args.owner} let ${l.args.spender} spend all of their ${labelFor(l.address) ?? l.address}. If the spender is compromised, the full balance is at risk.`,
        evidence: [logEv(l)],
      });
    } else if (l.event === "Paused") {
      add({ severity: "medium", title: "Contract paused", detail: `${l.addressLabel ?? l.address} paused by ${l.args.account}`, evidence: [logEv(l)] });
    }
  }

  if (x.tree) {
    walk(x.tree, (f) => {
      if (f.depth > 0 && f.error && x.status === "success") {
        add({
          severity: "low",
          title: "Inner call failed but the transaction succeeded",
          detail: `Frame ${f.path} (${f.fn ?? f.selector ?? f.type} on ${f.toLabel ?? f.to}) failed with "${f.revertReason ?? f.error}" and the caller continued. Make sure that failure is intended.`,
          evidence: [{ kind: "frame", path: f.path, hash: x.hash }],
        });
      }
      if (f.type === "DELEGATECALL" && f.depth > 0) {
        add({
          severity: "info",
          title: "Delegatecall executed",
          detail: `Frame ${f.path}: ${f.from} ran code from ${f.to} in its own storage context (${f.fn ?? f.selector ?? "fallback"}). Normal for proxies; dangerous if the target is user-controlled.`,
          evidence: [{ kind: "frame", path: f.path, hash: x.hash }],
        });
      }
      if (f.type === "SELFDESTRUCT") {
        add({ severity: "high", title: "SELFDESTRUCT executed", detail: `Frame ${f.path} by ${f.from}`, evidence: [{ kind: "frame", path: f.path, hash: x.hash }] });
      }
    });
  }
  return out;
}

function short(a?: string | null) {
  if (!a) return "?";
  return labelFor(a) ?? `${a.slice(0, 6)}...${a.slice(-4)}`;
}

/** Deterministic plain-English summary. Every sentence cites what it is based on. No model involved. */
export function narrate(e: TxExplanation): TxExplanation["narrative"] {
  const n: TxExplanation["narrative"] = [];
  const txEv: Evidence = { kind: "tx", hash: e.hash };
  const what = e.call.fn ? `called ${e.call.fn}()` : e.to ? (e.call.selector ? `called unknown function ${e.call.selector}` : "sent a plain value transfer") : "deployed a contract";
  n.push({ text: `${short(e.from)} ${what} on ${short(e.to)} in block ${e.block}. It ${e.status === "success" ? "succeeded" : "reverted"} using ${e.gasUsed.toLocaleString("en-US")} gas.`, evidence: [txEv] });
  if (e.tree && e.frameCount > 1) {
    const targets = new Set<string>();
    walk(e.tree, (f) => { if (f.depth > 0 && f.to) targets.add(short(f.to)); });
    n.push({ text: `Execution made ${e.frameCount - 1} internal call${e.frameCount > 2 ? "s" : ""}, ${e.maxDepth} level${e.maxDepth > 1 ? "s" : ""} deep, touching ${[...targets].slice(0, 5).join(", ")}${targets.size > 5 ? " and more" : ""}.`, evidence: [{ kind: "frame", path: "0", hash: e.hash }] });
  }
  for (const t of e.transfers.slice(0, 5)) {
    n.push({ text: `${t.formatted ?? t.amount} ${t.symbol ?? "tokens"} moved from ${short(t.from)} to ${short(t.to)}.`, evidence: [{ kind: "log", hash: e.hash, logIndex: t.logIndex, address: t.token }] });
  }
  if (e.transfers.length > 5) n.push({ text: `${e.transfers.length - 5} more token transfers are listed below.`, evidence: [txEv] });
  for (const l of e.logs) {
    if (l.event === "AnswerUpdated" && l.args) {
      n.push({ text: `${l.addressLabel ?? short(l.address)} published round ${l.args.roundId} with answer ${l.args.current}.`, evidence: [{ kind: "log", hash: e.hash, logIndex: l.logIndex, address: l.address }] });
    }
  }
  const slots = e.stateChanges.reduce((s, c) => s + c.storage.length, 0);
  const touched = e.stateChanges.filter((c) => c.storage.length).length;
  if (slots) n.push({ text: `${slots} storage slot${slots > 1 ? "s" : ""} changed in ${touched === 1 ? short(e.stateChanges.find((c) => c.storage.length)!.address) : `${touched} contracts`}.`, evidence: [txEv] });
  const serious = e.findings.filter((f) => f.severity === "high" || f.severity === "critical");
  if (serious.length) n.push({ text: `Shadowfork flagged ${serious.length} high-severity change${serious.length > 1 ? "s" : ""}: ${serious.map((f) => f.title.toLowerCase()).join("; ")}.`, evidence: serious.flatMap((f) => f.evidence) });
  else if (!e.findings.length) n.push({ text: "No security-relevant patterns were found in this transaction.", evidence: [txEv] });
  return n;
}
