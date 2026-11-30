// The execution engine: a local EVM that runs against lazily-fetched QIE mainnet state.
//
//   replayTransaction(hash)  re-executes a mined tx at its exact position in its block
//                            (state at N-1, then every earlier tx in block N, then the target)
//   traceCall(call, block)   what QIE's node refuses: trace an unsigned transaction
//   simulate(calls, block)   several calls in sequence on one fork, with state overrides
//
// QIE-specific behaviour reproduced here (measured, see docs/engine.md):
//   - Paris + PUSH0 rules (no TSTORE/TLOAD/MCOPY), chain id 1990, plus the RIP-7212 P256VERIFY precompile
//   - fee charged on max(gasUsed, gasLimit * minGasMultiplier) where minGasMultiplier = 0.5
//     (Ethermint feemarket); EthereumJS charges actual gas, so we correct balances after each tx

import { createBlock, type Block } from "@ethereumjs/block";
import { createCustomCommon, Hardfork, Mainnet, type Common } from "@ethereumjs/common";
import { createFeeMarket1559Tx, createLegacyTx, createTxFromRPC, type TypedTransaction } from "@ethereumjs/tx";
import { Account, bytesToHex, createAddressFromString, hexToBytes, type Address } from "@ethereumjs/util";
import { getActivePrecompiles, type CustomPrecompile, type PrecompileFunc, type PrecompileInput } from "@ethereumjs/evm";
import { createVM, runTx, type VM } from "@ethereumjs/vm";
import type { QieRpc, RawTx } from "../core/rpc.ts";
import { ForkStateManager, hintKey, hintsFor, learnHints } from "./state.ts";
import { prestate, Tracer, type AccountOut, type CallFrameOut, type GasProfile } from "./tracer.ts";

export const MIN_GAS_MULTIPLIER = { num: 1n, den: 2n };
const BLOCK_GAS_CAP = 40_000_000n;

export interface CallRequest {
  from?: string;
  to?: string | null;
  gas?: string | number;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  value?: string;
  data?: string;
  input?: string;
  nonce?: string;
}

export interface StateOverride {
  balance?: string;
  nonce?: string | number;
  code?: string;
  state?: Record<string, string>;
  stateDiff?: Record<string, string>;
}

export interface TracerConfig {
  tracer?: "callTracer" | "prestateTracer" | "shadowforkTracer";
  tracerConfig?: { withLog?: boolean; diffMode?: boolean; onlyTopCall?: boolean } | string;
}

export interface ExecutionReport {
  status: "success" | "reverted";
  gasUsed: number; // EVM gas (what a geth node reports)
  qieGasCharged: number; // what QIE actually bills: max(gasUsed, gasLimit/2)
  gasLimit: number;
  returnValue: string;
  error?: string;
  revertReason?: string;
  callTrace: CallFrameOut | null;
  prestate?: Record<string, AccountOut>;
  diff?: { pre: Record<string, AccountOut>; post: Record<string, AccountOut> };
  logs: { address: string; topics: string[]; data: string }[];
  profile?: GasProfile;
  fork: { block: number; accountFetches: number; storageFetches: number; rpcMs: number; execMs: number };
  /** Timestamp of the block the transaction executed in. */
  blockTimestamp: number;
}

/**
 * QIE's EVM ruleset, determined by differential replay against mainnet (docs/engine.md):
 * Paris + EIP-3855 (PUSH0) only.
 *   - NOT EIP-3860: with it, every contract creation costs exactly 2 gas per initcode word more than
 *     QIE charges, and QIE accepts initcode above the 49,152-byte limit.
 *   - NOT EIP-3651: BALANCE(COINBASE) costs 2,606 gas on QIE (cold), not 106.
 * Override with SHADOWFORK_EVM_RULES=shanghai to compare.
 */
export function qieCommon(chainId = 1990): Common {
  if (process.env.SHADOWFORK_EVM_RULES === "shanghai") return createCustomCommon({ chainId, name: "qie" }, Mainnet, { hardfork: Hardfork.Shanghai });
  return createCustomCommon({ chainId, name: "qie" }, Mainnet, { hardfork: Hardfork.Paris, eips: [3855] });
}

/**
 * QIE ships the RIP-7212 P256VERIFY precompile at 0x100 (secp256r1, used by passkey wallets):
 * 160-byte input (hash, r, s, x, y), 32-byte 1 on success, empty on failure, 3,450 gas.
 * Measured on mainnet: a passkey wallet's validateUserOp STATICCALLs 0x100 and the node charges 3,450.
 * EthereumJS implements the same check as EIP-7951 at 6,900 gas; we reuse it at QIE's price.
 */
const P256_ADDRESS = "0000000000000000000000000000000000000100";
const P256_GAS = 3450n;
let p256Impl: PrecompileFunc | undefined;
function qiePrecompiles(): CustomPrecompile[] {
  if (process.env.SHADOWFORK_EVM_RULES === "shanghai") return [];
  p256Impl ??= getActivePrecompiles(createCustomCommon({ chainId: 1990, name: "qie" }, Mainnet, { hardfork: Hardfork.Paris, eips: [7951] })).get(P256_ADDRESS);
  const impl = p256Impl!;
  return [{
    address: createAddressFromString("0x" + P256_ADDRESS),
    function: (opts: PrecompileInput) => {
      // Below QIE's price the built-in's own gas check (6,900) produces the standard out-of-gas result.
      if (opts.gasLimit < P256_GAS) return impl(opts);
      const r = impl({ ...opts, gasLimit: 1_000_000n }) as Awaited<ReturnType<PrecompileFunc>>;
      return { returnValue: r.returnValue, executionGasUsed: P256_GAS };
    },
  }];
}

/**
 * EthereumJS pre-warms every precompile address (EIP-2929). QIE does not pre-warm 0x100: the first
 * call to P256VERIFY in a transaction pays the cold account price (2,600), measured on the same
 * passkey transactions (2,500 gas short when warm). Undo the warming once runTx has applied it.
 */
function coldP256(vm: VM): VM {
  vm.evm.events!.on("beforeMessage", (msg: { depth: number }) => {
    if (msg.depth === 0) (vm.evm.journal as unknown as { alwaysWarmJournal: Map<string, Set<string>> }).alwaysWarmJournal.delete(P256_ADDRESS);
  });
  return vm;
}

export function qieCharged(gasUsed: bigint, gasLimit: bigint) {
  const floor = (gasLimit * MIN_GAS_MULTIPLIER.num) / MIN_GAS_MULTIPLIER.den;
  return gasUsed > floor ? gasUsed : floor;
}

const big = (v?: string | number | null) => (v === undefined || v === null || v === "" ? undefined : BigInt(v));

export class Fork {
  readonly state: ForkStateManager;
  readonly common: Common;
  private vmP: Promise<VM>;
  constructor(
    readonly rpc: QieRpc,
    /** Execute on top of the state at the END of this block. */
    readonly baseBlock: number,
  ) {
    this.common = qieCommon(rpc.config.chainId);
    this.state = new ForkStateManager(rpc, baseBlock);
    this.vmP = createVM({ common: this.common, stateManager: this.state, evmOpts: { customPrecompiles: qiePrecompiles() } }).then(coldP256);
  }

  vm() {
    return this.vmP;
  }

  async header(n: number, opts: { zeroBaseFee?: boolean; number?: number; timestamp?: number } = {}): Promise<Block> {
    const b = await this.rpc.getBlock(n, false);
    if (!b) throw new Error(`block ${n} not found`);
    const raw = b as unknown as Record<string, string>;
    return createBlock(
      {
        header: {
          number: BigInt(opts.number ?? b.number),
          timestamp: BigInt(opts.timestamp ?? b.timestamp),
          gasLimit: BigInt(b.gasLimit) > 0n ? BigInt(b.gasLimit) : BLOCK_GAS_CAP,
          coinbase: raw.miner ? hexToBytes(raw.miner as `0x${string}`) : undefined,
          baseFeePerGas: opts.zeroBaseFee ? 0n : BigInt(b.baseFeePerGas ?? "0x0"),
          difficulty: 0n,
          mixHash: raw.mixHash ? hexToBytes(raw.mixHash as `0x${string}`) : undefined,
        },
      },
      { common: this.common, skipConsensusFormatValidation: true, setHardfork: false },
    );
  }

  async applyOverrides(overrides?: Record<string, StateOverride>) {
    if (!overrides) return;
    for (const [addr, o] of Object.entries(overrides)) {
      const A = createAddressFromString(addr);
      const acct = (await this.state.getAccount(A)) ?? new Account();
      if (o.balance !== undefined) acct.balance = BigInt(o.balance);
      if (o.nonce !== undefined) acct.nonce = BigInt(o.nonce);
      await this.state.putAccount(A, acct);
      if (o.code !== undefined) await this.state.putCode(A, hexToBytes(o.code as `0x${string}`));
      if (o.state) {
        await this.state.clearStorage(A);
        for (const [k, v] of Object.entries(o.state)) await this.state.putStorage(A, hexToBytes(k as `0x${string}`), stripWord(v));
      }
      if (o.stateDiff) for (const [k, v] of Object.entries(o.stateDiff)) await this.state.putStorage(A, hexToBytes(k as `0x${string}`), stripWord(v));
    }
  }

  /** Run one transaction on the fork, optionally traced. Applies QIE's fee floor afterwards. */
  async run(tx: TypedTransaction, block: Block, opts: { trace?: TracerConfig; profile?: boolean; unsigned?: boolean } = {}): Promise<ExecutionReport> {
    const vm = await this.vmP;
    const cfg = typeof opts.trace?.tracerConfig === "string" ? JSON.parse(opts.trace.tracerConfig) : (opts.trace?.tracerConfig ?? {});
    const tracer = opts.trace || opts.profile ? new Tracer({ withLog: cfg.withLog ?? true, profile: opts.profile }) : null;
    tracer?.attach(vm.evm as never);
    const before = { ...this.state.stats };
    const hk = hintKey(tx.to?.toString(), bytesToHex(tx.data));
    const h = hintsFor(hk);
    // Best effort: a failed prefetch only means the reads happen lazily, as before.
    if (h && process.env.SHADOWFORK_PREFETCH !== "0") await this.state.prefetch(h.accounts, h.slots).catch(() => 0);
    const t0 = Date.now();
    this.state.startRecording();
    let res;
    try {
      res = await runTx(vm, {
        tx,
        block,
        skipHardForkValidation: true,
        skipBlockGasLimitValidation: true,
        skipBalance: opts.unsigned,
        skipNonce: opts.unsigned,
      });
    } finally {
      tracer?.release();
    }
    const pre = this.state.stopRecording();
    learnHints(hk, pre);
    const sender = tx.getSenderAddress();
    // QIE bills at least half the gas limit (Ethermint min-gas-multiplier). EthereumJS billed actual gas.
    const charged = qieCharged(res.totalGasSpent, tx.gasLimit);
    if (!opts.unsigned && charged > res.totalGasSpent) {
      const price = effectivePrice(tx, block);
      const acct = await this.state.getAccount(sender);
      if (acct) {
        acct.balance -= (charged - res.totalGasSpent) * price;
        await this.state.putAccount(sender, acct);
      }
    }
    const execMs = Date.now() - t0;

    const ex = res.execResult;
    const callTrace = tracer?.result() ?? null;
    if (callTrace) {
      // Match QIE's node: the top frame reports execution gas (no intrinsic, before refunds).
      callTrace.gasUsed = "0x" + (tracer?.topExecGas ?? 0n).toString(16);
      callTrace.gas = "0x" + tx.gasLimit.toString(16);
    }
    const touched = new Set<string>([sender.toString(), ...(tx.to ? [tx.to.toString()] : [])]);
    if (callTrace) collectTouched(callTrace, touched);
    let pState: ExecutionReport["prestate"];
    let diff: ExecutionReport["diff"];
    if (opts.trace?.tracer === "prestateTracer" || opts.trace?.tracer === "shadowforkTracer") {
      if (cfg.diffMode || opts.trace.tracer === "shadowforkTracer") diff = (await prestate(this.state, pre, true, new Set())) as ExecutionReport["diff"];
      if (!cfg.diffMode) pState = (await prestate(this.state, pre, false, new Set())) as ExecutionReport["prestate"];
    }
    return {
      status: ex.exceptionError ? "reverted" : "success",
      gasUsed: Number(res.totalGasSpent),
      qieGasCharged: Number(charged),
      gasLimit: Number(tx.gasLimit),
      returnValue: bytesToHex(ex.returnValue),
      error: ex.exceptionError ? (ex.exceptionError.error === "revert" ? "execution reverted" : ex.exceptionError.error) : undefined,
      revertReason: callTrace?.revertReason,
      callTrace,
      prestate: pState,
      diff,
      logs: (ex.logs ?? []).map(([a, topics, data]) => ({ address: bytesToHex(a), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(data) })),
      profile: tracer && opts.profile ? tracer.profile : undefined,
      blockTimestamp: Number(block.header.timestamp),
      fork: {
        block: this.baseBlock,
        accountFetches: this.state.stats.accountFetches - before.accountFetches,
        storageFetches: this.state.stats.storageFetches - before.storageFetches,
        rpcMs: this.state.stats.rpcMs - before.rpcMs,
        execMs,
      },
    };
  }

  /** Build an unsigned tx whose sender is whatever `from` says (no signature needed on a fork). */
  async unsignedTx(c: CallRequest, block: Block): Promise<TypedTransaction> {
    const from = createAddressFromString(c.from ?? "0x0000000000000000000000000000000000000000");
    const acct = await this.state.getAccount(from);
    const data = (c.input ?? c.data ?? "0x") as `0x${string}`;
    const base = {
      nonce: big(c.nonce) ?? acct?.nonce ?? 0n,
      gasLimit: big(c.gas) ?? (block.header.gasLimit < BLOCK_GAS_CAP ? block.header.gasLimit : BLOCK_GAS_CAP),
      to: c.to ? createAddressFromString(c.to) : undefined,
      value: big(c.value) ?? 0n,
      data: hexToBytes(data),
    };
    const tx =
      c.maxFeePerGas !== undefined
        ? createFeeMarket1559Tx({ ...base, maxFeePerGas: big(c.maxFeePerGas), maxPriorityFeePerGas: big(c.maxPriorityFeePerGas) ?? 0n }, { common: this.common })
        : createLegacyTx({ ...base, gasPrice: big(c.gasPrice) ?? 0n }, { common: this.common });
    // A fork has no signature to check. Impersonate the sender.
    return Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, { getSenderAddress: () => from, isSigned: () => true, hash: () => new Uint8Array(32) });
  }
}

function stripWord(v: string): Uint8Array {
  const b = hexToBytes(("0x" + BigInt(v).toString(16).padStart(2, "0").replace(/^(.)$/, "0$1")) as `0x${string}`);
  return BigInt(v) === 0n ? new Uint8Array(0) : b;
}

function effectivePrice(tx: TypedTransaction, block: Block): bigint {
  const t = tx as unknown as { gasPrice?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
  if (t.gasPrice !== undefined) return t.gasPrice;
  const base = block.header.baseFeePerGas ?? 0n;
  const tip = t.maxPriorityFeePerGas ?? 0n;
  const max = t.maxFeePerGas ?? 0n;
  return base + tip < max ? base + tip : max;
}

function collectTouched(f: CallFrameOut, s: Set<string>) {
  s.add(f.from.toLowerCase());
  if (f.to) s.add(f.to.toLowerCase());
  f.calls?.forEach((c) => collectTouched(c, s));
}

// ── high-level operations ──

export async function txFromRpc(raw: RawTx, common: Common): Promise<TypedTransaction> {
  return createTxFromRPC(raw as never, { common, allowUnlimitedInitCodeSize: true } as never) as Promise<TypedTransaction>;
}

/** Re-execute a mined transaction at its exact position: N-1 state, then the earlier txs of block N. */
export async function replayTransaction(rpc: QieRpc, hash: string, trace: TracerConfig = { tracer: "callTracer" }, opts: { profile?: boolean; seedFromNode?: boolean } = {}) {
  const tx = await rpc.getTransaction(hash);
  if (!tx?.blockNumber) throw new Error(`transaction ${hash} not found or not mined`);
  const n = Number(tx.blockNumber);
  const blockFull = (await rpc.getBlock(n, true)) as unknown as { transactions: RawTx[] };
  const fork = new Fork(rpc, n - 1);
  const block = await fork.header(n);
  const priors: string[] = [];
  if (opts.seedFromNode !== false) {
    // The node's prestate for THIS tx already includes the effects of earlier txs in the block,
    // so one call seeds everything the tx reads. Anything it misses is still fetched lazily.
    try {
      const pre = await rpc.call<Record<string, { balance?: string; nonce?: number }>>("debug_traceTransaction", [hash, { tracer: "prestateTracer" }]);
      // QIE quirk (measured): the node reports the SENDER as if the ante handler's upfront fee had
      // been refunded and its nonce bump undone: balance is +gasLimit*feeCap and nonce is -1.
      const s = pre[tx.from.toLowerCase()];
      if (s) {
        const feeCap = BigInt((tx as unknown as { maxFeePerGas?: string }).maxFeePerGas ?? tx.gasPrice ?? "0x0");
        s.balance = "0x" + (BigInt(s.balance ?? "0x0") - BigInt(tx.gas) * feeCap).toString(16);
        s.nonce = Number(tx.nonce);
      }
      fork.state.seed(pre as never);
    } catch {
      /* fall back to replaying the earlier transactions */
    }
  }
  const seeded = opts.seedFromNode !== false && fork.state["remoteAccounts"].size > 0;
  if (!seeded) {
    for (const t of blockFull.transactions) {
      if (t.hash.toLowerCase() === hash.toLowerCase()) break;
      await fork.run(await txFromRpc(t, fork.common), block);
      priors.push(t.hash);
    }
  }
  const report = await fork.run(await txFromRpc(tx, fork.common), block, { trace, profile: opts.profile });
  return { ...report, block: n, priorTxs: priors.length };
}

/** debug_traceCall: run an unsigned call against the state at the end of `blockNumber`. */
export async function traceCall(rpc: QieRpc, call: CallRequest, blockNumber: number, trace: TracerConfig = { tracer: "callTracer" }, overrides?: Record<string, StateOverride>, opts: { profile?: boolean } = {}) {
  const fork = new Fork(rpc, blockNumber);
  await fork.applyOverrides(overrides);
  const noPrice = call.gasPrice === undefined && call.maxFeePerGas === undefined;
  const block = await fork.header(blockNumber, { zeroBaseFee: noPrice });
  const tx = await fork.unsignedTx(call, block);
  return fork.run(tx, block, { trace, unsigned: true, profile: opts.profile });
}

void ({} as Address);
