# The Shadowfork engine

A local EVM that executes against QIE mainnet state, with QIE's actual rules, and is checked against the QIE node transaction by transaction.

## Why it exists

QIE's public nodes can trace a transaction only after it is mined. They have no `debug_traceCall`, no `eth_simulateV1`, and no state overrides on `eth_call`. Without those you cannot see what a transaction will do before signing it. You also cannot test an upgrade against real usage, or explain a revert in a transaction that was never sent. Tenderly, Blockaid and wallet transaction previews all rely on these primitives, and none of them support QIE.

## Architecture

```text
              JSON-RPC (POST /rpc)                CLI / Hardhat plugin / web
                      |                                    |
             src/proxy/server.ts  -- local methods -->  src/engine/*
                      |  everything else                   |
                      v                                    v
              src/core/rpc.ts  (failover rpc1..rpc5, batching, record/replay fixtures)
                      |
              QIE mainnet archive RPC
```

| File | Role |
|---|---|
| `src/engine/state.ts` | `ForkStateManager`. The base layer is QIE state at block N, fetched lazily (balance, nonce and code in one JSON-RPC batch, storage per slot) and cached. Every EVM write goes to an overlay with checkpoint, commit and revert, so nested reverts roll back exactly. Each transaction's first read of every account and slot is recorded, which gives a true prestate and diff |
| `src/engine/tracer.ts` | Built on EthereumJS `step` / `beforeMessage` / `afterMessage` events. Outputs geth `callTracer` frames (call type read from the opcode that created the message), per-frame logs captured at `LOGn` from stack and memory, reverted logs dropped, plus `prestateTracer` with a real `diffMode` and an opcode-level gas profile by contract and selector |
| `src/engine/engine.ts` | `Fork`: block headers from the real block, state overrides, unsigned transactions with an impersonated sender, and QIE's fee floor applied to the sender after each run. `replayTransaction` executes a mined tx at its exact position. `traceCall` is `debug_traceCall` |
| `src/engine/simulate.ts` | `eth_simulateV1`, asset changes (native value, ERC-20 `Transfer`, wrapped-native `Deposit`/`Withdrawal`), gas advice |
| `src/engine/regress.ts` | Upgrade regression: history from the explorer `txlist` plus the contract's logs. Each transaction runs twice from the same pre-state, once with the deployed code and once with the candidate (installed at the EIP-1967 implementation for proxies), then the two are diffed |
| `src/engine/verify.ts` | Differential verification against the node |

## QIE's real rules, as measured

These were determined by re-executing mainnet transactions and by running opcode probes through `eth_call` on the node. They are not taken from documentation.

| Rule | Evidence | Engine setting |
|---|---|---|
| `PUSH0` works | probe `0x5f5ff3` returns | EIP-3855 on |
| `TSTORE`/`TLOAD`/`MCOPY`/`BLOBBASEFEE` rejected | "invalid opcode: opcode 0x5c not defined" | Cancun off |
| **No EIP-3860 initcode metering** | Two creation transactions differed by exactly 2 gas per initcode word with 3860 on, and matched with it off. A 50,000-byte initcode (over the 49,152 limit) is accepted | EIP-3860 off |
| **No EIP-3651 warm coinbase** | `BALANCE(COINBASE)` costs 2,606 gas (cold), not 106 | EIP-3651 off |
| **P256VERIFY at 0x100 (RIP-7212)** | Two passkey-wallet `handleOps` transactions diverged in the hourly verification (frame count 11 vs 13, ours reverted). The node's trace shows a 160-byte STATICCALL to 0x100 costing 3,450 and returning 1; the parent frames cost 2,500 more than a warm call | custom precompile at 3,450 gas, removed from the pre-warmed set (`qiePrecompiles`, `coldP256` in engine.ts) |
| **Billed gas = max(gasUsed, gasLimit / 2)** | All 12 sampled recent transactions with limits above 2x usage were billed exactly half the limit | `qieCharged()`; the sender is debited the difference |
| Top-level `gasUsed` in the node's callTracer is execution gas (no intrinsic, before refund) | Matches across every verified transaction | Same in our output |

The result is **Paris + EIP-3855**, which is not Shanghai. A tool that assumes Shanghai mis-prices every contract creation and every first access to the coinbase. `src/engine/engine.test.ts` includes a negative control: with standard Shanghai rules, the recorded factory transaction does not match the node.

## Node quirks the engine works around

| Quirk | Effect if ignored |
|---|---|
| `tracerConfig` must be a JSON string (`-32602` on an object) | Every geth-style client call fails |
| `diffMode` and `withLog` are silently ignored | Clients receive a different shape than they asked for |
| `prestateTracer` reports the sender as if the upfront fee were refunded and the nonce bump undone (balance +gasLimit*feeCap, nonce -1) | Seeding a replay from it fails with "nonce too low" |
| `eth_getLogs` is capped at 10,000 blocks | History scans must page |
| No `eth_createAccessList`, no WebSocket | No prefetch hints: state is fetched lazily, with batching |

## Verification

`npx shadowfork verify --count N` (or `scripts/verify-engine.ts N lazy`) samples recent mainnet transactions with diverse (to, selector) shapes and re-executes each **independently**. It uses no node trace: the state comes from the archive RPC and every earlier transaction in the block is replayed first. It then compares, per call frame: type, from, to, input, output, error, value and gasUsed. It also compares status, every log against the receipt, and billed gas against `receipt.gasUsed`. Results are written to `docs/verification/engine-lazy.json`.

`npm test` replays recorded mainnet responses (`fixtures/rpc`) offline:
- a QIEDEX swap and a factory that deploys two contracts, matched frame by frame;
- the Shanghai negative control;
- the QUSDC regression cases.

## Upgrade regression semantics

| Verdict | Meaning |
|---|---|
| `identical` | Same status, return data, events and storage writes, and same gas |
| `gas-only` | Same behaviour, different gas |
| `exceeds-original-gas-limit` | Fails at the transaction's original limit and behaves identically with more gas. Common because wallets set limits from `eth_estimateGas` against the old code, and the 63/64 call-gas rule shrinks the margin |
| `behaviour-changed` | Return data, events or storage writes differ. Fee flows (sender and coinbase balances) are excluded |
| `now-reverts` / `now-succeeds` | The status flipped |
| `baseline-mismatch` | The baseline replay does not match what happened on chain, so the case is excluded. This keeps simulator error out of the verdicts |

Demo results on QUSDC (`0x3f43...5da5`, verified source, recompiled with the verified settings):

| Candidate | Result on recent real history |
|---|---|
| `QUSDC.v1` (recompile of the deployed source) | all identical, baseline fidelity 100% |
| `QUSDC.v2-safe` (adds `version()`, `mintBatch()`) | 0 behaviour changes; some transactions exceed their original, tightly estimated gas limits |
| `QUSDC.v2-bug` (`transferFrom` spends the allowance of `to` instead of `msg.sender`) | real QIEDEX router swaps now revert with `TransferHelper::transferFrom: transferFrom failed`; calls where spender == recipient are correctly unaffected |

## Limits

- The block context comes from the target block's header. `BLOCKHASH` reads through to the node.
- Unsigned simulation sets the base fee to 0 when no gas price is given, as `eth_call` does on geth.
- QIE's Cosmos-side state (staking, IBC) is invisible to the EVM and therefore to the engine.
- Per-call latency is dominated by archive reads: about 2 to 5 seconds cold for a swap, and under 400 ms of execution.
