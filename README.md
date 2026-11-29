# Shadowfork

**Security infrastructure for QIE developers: explain any mainnet transaction, risk-scan any contract, catch builds that will break on QIE before you deploy, and enforce on-chain limits that a monitoring alert can trigger.**

Track: **Developer Infrastructure & Tooling** · Chain: **QIE mainnet (1990)** · No token required.

```text
$ shadowfork preflight artifacts/CancunVault.json
FAIL CancunVault
  TSTORE (EIP-1153 transient storage) at pc 341: not supported on QIE
  TLOAD  (EIP-1153 transient storage) at pc 378: not supported on QIE
  fix: Recompile with evmVersion "shanghai"
  live deploy dry-run on QIE: invalid opcode: opcode 0x5c not defined
```

That contract compiles cleanly and passes every local test. On QIE mainnet it can never be deployed, because **QIE is a Shanghai-level EVM** and current `solc` targets Cancun by default. We found that by probing the chain, not from the docs, which do not mention it. Finding things like this is what Shadowfork is for.

---

## What it found on QIE mainnet (2026-11-29)

These are live results, reproducible with the commands shown:

| Finding | How | Reproduce |
|---|---|---|
| **QIE/USD oracle stale for 34h**, XAUt/USD for 2.1 days, while BTC/ETH/SOL feeds update every 30 to 50 min | `latestRoundData()` plus each feed's own `AnswerUpdated` history, so "stale" is judged against the feed's observed heartbeat | `npm run shadowfork -- oracles` |
| **QUSDC's `DEFAULT_ADMIN_ROLE` is held by a single EOA** that can grant `MINTER_ROLE` | Deployment block found by binary search over archive state, then `RoleGranted` logs, then `hasRole()` checked at the current block | `npm run shadowfork -- scan 0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5` |
| **QIE rejects `TSTORE`/`TLOAD`/`MCOPY`/`BLOBBASEFEE`** (Shanghai EVM) | Each opcode run in an `eth_call` with no target | `npm run shadowfork -- probe` |
| **`debug_traceTransaction` works on every public RPC; `debug_traceCall` does not**; tracer config must be a JSON *string*; `diffMode` and `withLog` are silently ignored | Live method probes | `npm run shadowfork -- probe` |

The QUSDC result is a centralization fact, not a vulnerability: it says who holds the keys. It is the question a protocol integrating QUSDC should be able to answer in one command.

| Tx Inspector (real QIEDEX swap) | Deploy Preflight |
|---|---|
| ![Tx Inspector](docs/screenshots/tx-inspector.png) | ![Preflight](docs/screenshots/preflight.png) |
| **Contract Scan (QUSDC)** | **Live Monitor** |
| ![Contract scan](docs/screenshots/contract-scan.png) | ![Monitor](docs/screenshots/monitor.png) |

## What it does

| Surface | What you get | Built on |
|---|---|---|
| **Tx Inspector** | Paste a hash and get a decoded call tree, token flows, storage diff, findings and a plain-English summary in which every sentence cites a frame, log or slot | `debug_traceTransaction` (callTracer + prestateTracer), receipts, end-of-block state reads |
| **Contract Scan** | Grade A to F, proxy and admin detection (EIP-1967, EIP-1167), owner and role holders, privileged selectors, dangerous opcodes. Works without verified source | Bytecode disassembly, EIP-1967 slots, archive `eth_call` |
| **Deploy Preflight** | Will this artifact run on QIE? Static opcode check plus a live deploy dry-run against mainnet state. Nothing is signed | `eth_call` with creation code |
| **Live Monitor** | Indexes watched contracts, evaluates YAML policies, streams alerts with evidence, tracks oracle health | Paged `eth_getLogs`, SSE |
| **Policies as code** | Strictly validated YAML with a canonical hash. Anchor it in `PolicyRegistry` and every alert becomes checkable against what was published | keccak256 of canonical JSON |
| **TreasuryGuard** | On-chain per-tx and daily limits plus a recipient allowlist for a treasury. A Shadowfork alert can **pause** it, and the guardian key can do nothing else | Solidity, OpenZeppelin `Ownable2Step` |
| **CLI + GitHub Action** | `shadowfork tx / scan / preflight / oracles / probe / policy`, with `--fail-on high` gating for CI | Same core library |

## The response loop (verified end to end)

```text
withdraw 1.5 from GuardedVault  -> TreasuryGuard.check() refuses: Blocked(PER_TX_LIMIT), nothing moves
Shadowfork indexes Blocked        -> alert "TreasuryGuard blocked a withdrawal: PER_TX_LIMIT" (rule guard-blocked, policy hash ...)
liquidity-drop rule fires       -> pause_guard action -> TreasuryGuard.pause(vault, alertId) signed by the guardian key
guardian tries unpause()        -> reverts. Only the owner (a multisig) can unpause, change limits or move funds
```

`npm run e2e:local` runs that whole loop against a local chain and asserts every step. Off-chain alerts cannot reverse a finalized transaction. The guard can, because it runs inside the transaction, and Shadowfork's only on-chain power is to pull the brake.

## Quickstart

```bash
npm install && npm --prefix contracts install
npx vite build --config web/vite.config.ts
npm start                                   # http://localhost:8787, indexing QIE mainnet
```

```bash
npm run shadowfork -- tx 0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0
npm run shadowfork -- scan 0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5 --fail-on high
npm run shadowfork -- preflight fixtures/artifacts/CancunVault.cancun.json
npm run shadowfork -- oracles
npm run shadowfork -- probe
```

No API keys. Shadowfork reads QIE mainnet through the public RPCs and fails over across `rpc1` to `rpc5`.

### Deploy the contracts to QIE mainnet

```bash
npm run keys                     # creates deployer + pause-only guardian keys in .env (gitignored), prints addresses
# send a little QIEV3 to the deployer address for gas
npm run contracts:deploy:mainnet # PolicyRegistry, TreasuryGuard, GuardedVault; anchors the default policy hash
npm run contracts:demo:mainnet   # real allowed / blocked / paused withdrawals, for the monitor to pick up
```

`contracts/deployments/qieMainnet.json` records every address and transaction. The server reads it on start, watches the contracts and checks the running policy against the on-chain registry.

### Use it in CI

```yaml
- uses: <owner>/shadowfork-qie@main
  with:
    artifacts: artifacts/contracts/Vault.sol/Vault.json   # fails on Cancun-only opcodes
    scan: "0xYourDeployedContract"                        # fails on high-severity findings
    fail-on: high
```

## Architecture

```mermaid
flowchart LR
  subgraph surfaces[Surfaces]
    UI[web/ dashboard]
    CLI[src/cli shadowfork]
    GHA[action.yml CI gate]
  end
  subgraph core[src/core]
    RPC[rpc.ts seam: failover, fixtures]
    TR[trace.ts explainer]
    SC[scan.ts risk scanner]
    CP[compat.ts preflight]
    OR[oracle.ts feed health]
    PO[policy.ts + engine.ts]
  end
  SRV[src/server: API, indexer, SSE, SQLite]
  QIE[(QIE mainnet RPC 1..5)]
  SOL[contracts/: PolicyRegistry, TreasuryGuard, GuardedVault]
  UI --> SRV --> core
  CLI --> core
  GHA --> CLI
  RPC --> QIE
  SRV -- pause_guard, guardian key --> SOL
  SOL -- Blocked / GuardPaused events --> SRV
```

Every box is a folder or a file. See [docs/architecture.md](docs/architecture.md) for the design decisions and [docs/qie-integration.md](docs/qie-integration.md) for everything we learned about QIE's RPC.

## Verification

| Check | Command | Result |
|---|---|---|
| Engine tests (policy hashing, rules, bytecode, compat, reverts, plus a recorded mainnet swap replayed offline) | `npm test` | 18 passing |
| Contract tests (limits, daily window, fail-closed, guardian cannot escalate) | `npm run contracts:test` | 15 passing |
| End-to-end: deploy, guard demo, indexing, alerts, live guardian pause, escalation refused | `npm run e2e:local` | PASS |
| Our own contracts pass QIE preflight with live deploy dry-run (~0.72M and ~1.11M gas) | CI job `qie-preflight` | PASS |
| Typecheck | `npx tsc --noEmit` | clean |

## What is real, what is not yet

- **Real:** every number on the dashboard comes from QIE mainnet. Tracing, scanning, oracle health, preflight and monitoring all run against live chain state. The response loop is proven on a local chain by `npm run e2e:local`.
- **Pending a funded key:** the mainnet deployment of the three contracts. The scripts are ready (`npm run contracts:deploy:mainnet`). Until they are deployed, the Policies page says "Not anchored" rather than pretending otherwise.
- **Not built (roadmap):** source-level static analysis (Slither), fuzzing, forked simulation of unsigned transactions (QIE has no `debug_traceCall`, so this needs a local fork), the AI copilot, the Python SDK and the MCP server. QIE already ships an official Wallet MCP, so we did not duplicate it.
- **Limits:** state "after" values are end-of-block (QIE ignores `diffMode`). The UI says so when a block has more than one transaction. Role discovery reads the deployment window (first 10k blocks) and then verifies current holders with `hasRole()`, so roles granted later are missed.

## Repository

```text
src/core/        chain seam, tracer, scanner, preflight, oracle, policy engine (shared by everything)
src/server/      Fastify API, indexer loop, SQLite store, response actions, SSE
src/cli/         the shadowfork CLI
web/             React + Tailwind dashboard
contracts/       Solidity (Shanghai target), Hardhat tests, deploy and demo scripts
policies/        default mainnet policy and examples
fixtures/        Cancun vs Shanghai artifacts used by tests and the preflight demo
recon/           research brief and RPC spike log from hour one
```

MIT licensed. Uses OpenZeppelin Contracts (MIT), viem (MIT), Fastify (MIT), React (MIT).
