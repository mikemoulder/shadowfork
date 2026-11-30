# Shadowfork

**`debug_traceCall`, `eth_simulateV1` and upgrade regression testing for QIE, from a local EVM that matches QIE's real rules and is checked against the QIE node transaction by transaction.**

Track: **Developer Infrastructure & Tooling** · Chain: **QIE mainnet (1990)** · No API keys, no token.

**Live:** [https://shadowfork.pages.dev](https://shadowfork.pages.dev) · JSON-RPC endpoint at [`https://shadowfork.pages.dev/rpc`](https://shadowfork.pages.dev/rpc) · tools at [`/app/`](https://shadowfork.pages.dev/app/) · docs at [`/docs/`](https://shadowfork.pages.dev/docs/) · [endpoint status](https://shadowfork.pages.dev/app/#/status) · source on [GitHub](https://github.com/mikemoulder/shadowfork) · npm: [`shadowfork`](https://www.npmjs.com/package/shadowfork), [`hardhat-shadowfork`](https://www.npmjs.com/package/hardhat-shadowfork)

```text
$ curl $QIE_RPC -d '{"method":"debug_traceCall", ...}'
{"error":{"code":-32601,"message":"the method debug_traceCall does not exist/is not available"}}

$ curl http://localhost:8545 -d '{"method":"debug_traceCall", ...}'          # npx shadowfork rpc
CALL  QIEDEX Router  swapExactETHForTokens(...)          103,149 gas
├─ STATICCALL  QIEDEX-LP  getReserves()                    2,517
├─ CALL        WQIE       deposit{value: 100 QIE}()       23,846  (1 log)
├─ CALL        WQIE       transfer(pair, 100e18)           7,893  (1 log)
└─ CALL        QIEDEX-LP  swap(0, 16719396, me, 0x)       49,072  (2 logs)
   ├─ CALL        QUSDC   transfer(me, 16.719396)         13,478
   ...
```

QIE's public nodes trace transactions only after they are mined. Shadowfork runs its own EVM against QIE's archive state, so you can trace, simulate and regression-test **before** anything is signed. It is a drop-in JSON-RPC endpoint: point Foundry, Hardhat, viem, ethers or a wallet at it and nothing else changes.

| Simulate an unsigned swap | Upgrade regression on real QUSDC history |
|---|---|
| ![Simulate](docs/screenshots/simulate.png) | ![Regression](docs/screenshots/regress.png) |

## What we found out about QIE by building this

All of these were measured on mainnet, and the measurement is reproducible from the repo.

| Finding | How we know | Why it matters |
|---|---|---|
| **QIE's EVM is Paris + PUSH0, not Shanghai.** No EIP-3860 initcode metering, no EIP-3651 warm coinbase, no Cancun opcodes | Two factory transactions differed from our Shanghai replay by exactly 2 gas per initcode word and matched with 3860 off. `BALANCE(COINBASE)` costs 2,606 gas on the node (cold). A 50 kB initcode is accepted | Any simulator or gas estimator that assumes Shanghai is wrong on QIE. `npm test` includes the negative control |
| **QIE ships a P256VERIFY precompile at `0x100`** (RIP-7212, 3,450 gas, not pre-warmed). It is not in QIE's docs | Shadowfork's hourly verification flagged two passkey-wallet `handleOps` transactions; the node's trace showed the call to `0x100`. With the precompile added both match frame for frame | Passkey and WebAuthn wallets work on QIE. A simulator without it reports their transactions as reverting |
| **QIE bills `max(gasUsed, gasLimit / 2)`** | Every sampled recent transaction with headroom was billed exactly half its limit. The oracle updater pays for 1,250,000 gas to do about 132,000 gas of work | `shadowfork_simulate` returns the cheapest safe limit. See the gas audit below |
| **The node's `prestateTracer` misreports the sender** (balance +gasLimit×feeCap, nonce −1) | Compared with `eth_getBalance` / `eth_getTransactionCount` at N−1 | Seeding a replay from it fails. Shadowfork corrects it |
| `tracerConfig` must be a JSON string; `withLog` and `diffMode` are silently ignored; no `debug_traceCall`, `eth_simulateV1`, `eth_createAccessList` or WebSocket; `eth_getLogs` capped at 10,000 blocks | Live probes (`npx shadowfork probe`) | The endpoint fills every one of these gaps |

Engine internals, rules and verification: **[docs/engine.md](docs/engine.md)**.

## Verified against the QIE node

| Check | Result |
|---|---|
| Independent re-execution of recent mainnet transactions (`npx shadowfork verify`): every call frame's type, from, to, input, output, error, value and gasUsed, plus status, logs and billed gas | **40/40 transactions identical, 89 call frames** ([docs/verification/engine-lazy.json](docs/verification/engine-lazy.json)) |
| Engine tests, offline, from recorded mainnet responses (`npm test`) | 28 passing, including a frame-by-frame match on a QIEDEX swap, a CREATE-in-CREATE factory and a passkey-wallet user operation, the Shanghai negative control, and the QUSDC regression cases |
| Regression baseline fidelity (baseline replay == what happened on chain) | 25/25 on QUSDC history |
| Contract tests (`npm run contracts:test`) | 15 passing |

## Upgrade regression: test your upgrade against real usage

```bash
npx shadowfork regress 0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5 artifacts/QUSDC.json --limit 25 --fail
```

Every recent transaction that touched the contract runs twice from the identical pre-state: once with the deployed code and once with yours. Differences in status, return data, events or storage writes are reported per transaction. EIP-1967 proxies are handled by swapping the implementation. On QUSDC (verified source, recompiled with the verified settings):

| Candidate | Verdict on real history |
|---|---|
| Recompiled deployed source | every transaction identical |
| v2 adding `version()` and `mintBatch()` | **no behaviour change**. Several transactions would exceed their original, tightly estimated gas limits; reported separately |
| v2 with a "simplified" `transferFrom` that checks the allowance of `to` instead of `msg.sender` | **real QIEDEX swaps now revert** (`TransferHelper::transferFrom: transferFrom failed`). Lending calls where spender == recipient are correctly unaffected |

## Before you sign, and before you upgrade

| Check | What it does | Measured on mainnet |
|---|---|---|
| **Transaction preview** (`shadowfork_preview`, `npx shadowfork preview`) | What a wallet should show: what you send and receive, allowances you grant, contracts that run (unverified ones flagged), the fee in QIE and USD, and warnings | Flags an unlimited QUSDC allowance to an address with no code as danger |
| **Revert explainer** (`shadowfork_explain`, and every failed simulation) | Finds the frame where the failure started, decodes `Error`, `Panic` and custom errors from verified ABIs, and suggests the fix | `QiedexRouter: EXPIRED`, `INSUFFICIENT_OUTPUT_AMOUNT`, `ERC20InsufficientBalance(...)` decoded with fixes |
| **Sandwich exposure** (`shadowfork_sandwich`) | Front-run, your swap and back-run on one fork per attack size: the output a bot can take within your slippage | 100 QIE swap with `amountOutMin` 0: a front-run took 33.8% of the output; with 5% slippage allowed, 2.8% |
| **Storage layout check** (`npx shadowfork layout`) | Recompiles the deployed contract's verified source with its exact compiler and compares slots with your build | A QUSDC build that only reorders its parents moves every variable by one slot |
| **Invariant fuzzing** (`npx shadowfork fuzz`) | Seeded transfer/approve/transferFrom sequences between real holders on a fork, checking supply, conservation, liveness, allowance, events and inherited state | The broken transferFrom fails liveness; the reordered build fails inherited state before any transfer |
| **Continuous verification** (`/app/#/status`) | The server re-executes fresh mainnet transactions every hour and diffs them against the node | Run history on the status page |

Simulation is also faster: base state is shared per block, and the accounts and slots a function read last time are fetched in one batch, so a cold swap simulation dropped from 4.0 s to 1.3 s (0.23 s at the same block).

| Wallet preview with sandwich check | Layout check and invariant fuzzing |
|---|---|
| ![Preview](docs/screenshots/preview.png) | ![Checks](docs/screenshots/regress-checks.png) |

## Gas audit

`npx shadowfork gas-audit` re-executes recent mainnet transactions to measure what each one really needed, then compares that with what QIE billed. Across the latest 150 transactions (blocks 12,238,210 to 12,268,209):

| | |
|---|---|
| Transactions billed the half-limit floor instead of their real usage | **135 / 150 (90%)** |
| Gas billed vs gas actually needed | 58,561,669 vs 21,401,249: **63% of billed gas paid for nothing** |
| Share of all fees that was floor overpayment | **71%** |
| Largest overpayer | the oracle updater `0xda55…4d30`: 30 transactions, each billed 1,250,000 gas for about 132,000 of work |

QIE gas is cheap, so the absolute amounts are small today. The ratio is the point: every wallet and script on QIE that pads its gas limit pays for the padding. `shadowfork_simulate` returns the cheapest safe limit. Raw data: [docs/verification/gas-audit.json](docs/verification/gas-audit.json).

## Use it

```bash
npm install
npx shadowfork rpc --port 8545                    # the endpoint (also served at /rpc by `npm start`)
npm run build && npm start                        # info page at /, docs at /docs/, tools at /app/, endpoint at /rpc
npx shadowfork simulate --from 0x… --to 0x… --data 0x… --value 100000000000000000000 --balance 1000000000000000000000
npx shadowfork replay 0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0
npx shadowfork regress <address> <artifact.json> --limit 50 --fail
npx shadowfork gas-audit --blocks 30000
npx shadowfork verify --count 30
```

### JSON-RPC methods served locally

| Method | Notes |
|---|---|
| `debug_traceCall` | `callTracer` (with `withLog`) and `prestateTracer` (with `diffMode`); `stateOverrides` supported |
| `eth_simulateV1` | Sequential calls across simulated blocks, state and block overrides, per-call logs |
| `eth_call` with state overrides | Executed on a local fork when a 3rd parameter is present |
| `debug_traceTransaction` | Forwarded to the node, except `withLog` / `diffMode`, which are re-executed locally because the node ignores them. Object `tracerConfig` accepted |
| `shadowfork_simulate` | Trace, asset changes, true state diff, gas profile and QIE gas advice |
| `shadowfork_replay`, `shadowfork_regress`, `shadowfork_preflight`, `shadowfork_capabilities` | As named |
| anything else | Forwarded to QIE with failover across rpc1 to rpc5 (batches supported) |

### Hardhat

```js
require("hardhat-shadowfork");           // packages/hardhat-shadowfork
module.exports = { shadowfork: { rpc: "http://127.0.0.1:8545" } };
```

```bash
npx hardhat shadowfork:preflight                                   # every contract vs QIE's rules + live deploy dry-run
npx hardhat shadowfork:regress --contract QUSDCv2 --address 0x3f43…5da5   # fails the build on behaviour change
```

Both run in this repo's own `contracts/` project.

### CI

`action.yml` gates pull requests on `preflight` and contract scans. `regress --fail` exits 1 on a behaviour change.

## Also in the box

These are built on the same core:

- **Monitor** (`/app/#/monitor`): paged indexer over watched contracts (QUSDC, WQIE, QIEDEX pair, QIE Oracle feeds), YAML policies with canonical hashes, alerts over SSE, oracle freshness judged against each feed's observed heartbeat. On 2026-11-29 it found QIE/USD 34h stale and XAUt/USD 2.1 days stale.
- **Contract scan**: proxy and admin detection, privileged selectors, and AccessControl role holders found by binary-searching the deployment block in archive state, then checking `hasRole()`. It found that QUSDC's `DEFAULT_ADMIN_ROLE` is held by a single EOA.
- **Deploy preflight**: opcode check against QIE's rules plus an `eth_call` deploy dry-run.
- **On-chain response, optional** (`contracts/`): `PolicyRegistry` anchors policy hashes. `TreasuryGuard` and `GuardedVault` enforce per-tx and daily limits; the off-chain guardian key can only pause. `npm run e2e:local` proves the loop.

## Architecture

```mermaid
flowchart LR
  subgraph clients[Your tools]
    F[Foundry / Hardhat / viem / wallet]
    HP[hardhat-shadowfork]
    CLI[npx shadowfork]
    WEB[web/]
  end
  RPC[src/proxy: JSON-RPC endpoint /rpc]
  subgraph engine[src/engine]
    ST[state.ts: lazy fork of QIE archive + journaled overlay]
    TR[tracer.ts: callTracer / prestate diff / gas profile]
    EN[engine.ts: Paris+PUSH0, QIE fee floor]
    RG[regress.ts]
    VF[verify.ts]
  end
  SEAM[src/core/rpc.ts: failover, batching, fixtures]
  QIE[(QIE mainnet archive RPC)]
  F --> RPC
  HP --> RPC
  WEB --> RPC
  CLI --> engine
  RPC --> engine
  RPC -- other methods --> SEAM
  engine --> SEAM --> QIE
```

## What is real, what is not yet

- **Real:** every number above comes from QIE mainnet. The engine, the endpoint, regression, the CLI, the Hardhat plugin and the web app all run against live chain state.
- **No contract of our own on mainnet, by design:** Shadowfork is off-chain developer tooling. It works on contracts already deployed to QIE mainnet; QUSDC, the QIEDEX router and pairs, and the QIE Oracle feeds are the demo targets. The on-chain response contracts in `contracts/` are optional, tested (15 Hardhat tests and `npm run e2e:local`), and deploy with `npm run contracts:deploy:mainnet` for teams that want policy anchoring and pause-only enforcement on their own contracts.
- **Not built:** source-level static analysis, an AI copilot, a Python SDK.
- **Limits:** see [docs/engine.md](docs/engine.md#limits).

## Repository

```text
src/engine/      the EVM engine: lazy fork state, tracer, replay, simulate, regression, verification
src/proxy/       the JSON-RPC endpoint
src/cli/         npx shadowfork
src/core/        RPC seam, decoders, scanner, preflight, oracle, policy engine
src/server/      web API, monitor, SQLite, SSE (serves /rpc too)
web/             React + Tailwind app
packages/hardhat-shadowfork/   Hardhat plugin
contracts/       PolicyRegistry, TreasuryGuard, GuardedVault (+ QUSDC v2 demo candidate)
fixtures/        recorded mainnet RPC responses, QUSDC source and candidates
docs/            engine.md, qie-integration.md, architecture.md, verification/
```

MIT. Built on EthereumJS (MPL-2.0), viem (MIT), Fastify (MIT), OpenZeppelin Contracts (MIT), React (MIT).
