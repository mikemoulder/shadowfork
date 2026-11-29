# QIE integration notes

Everything here was measured against QIE mainnet (chain 1990) on 2026-11-29. `npm run shadowfork -- probe` re-runs the checks.

## RPC behaviour

| Behaviour | Measured | What Shadowfork does about it |
|---|---|---|
| `debug_traceTransaction` with `callTracer` and `prestateTracer` | Works on rpc1 to rpc5 | Core of the Tx Inspector |
| `tracerConfig` must be a **JSON string** | An object returns `-32602 cannot unmarshal object into ... tracerConfig of type string` (Ethermint behaviour) | `rpc.ts` sends `JSON.stringify(config)` |
| `prestateTracer` `diffMode` | Silently ignored, returns plain prestate | Post-state read at end of block, labelled as such in the API and UI |
| `callTracer` `withLog` | Silently ignored | Logs taken from the receipt |
| `debug_traceCall` | `-32601` not available | Preflight uses `eth_call` and `eth_estimateGas`; unsigned-tx tracing is on the roadmap via a local fork |
| `trace_*` (Parity style) | Not available | Not used |
| `eth_getLogs` range | Hard cap 10,000 blocks (`maximum [from, to] blocks distance: 10000`) | `getLogs()` pages automatically; the indexer takes at most 3 windows per tick so a backfill never starves the live edge |
| WebSocket / `eth_subscribe` | No endpoint found (405 on `/`, 404 on `/ws`); `notifications not supported` over HTTP | Poll every 4s |
| Archive state | `eth_call`, `eth_getCode`, `eth_getStorageAt` work at least 5M blocks back | Historical scans (`--block`) and deployment-block binary search |
| Finality | CometBFT, one block | No reorg handling needed; events keyed `chainId:block:logIndex` |
| Latency | ~0.2 to 0.6s per call | Endpoint health tracked per URL; failover on transport errors only |

## EVM level

QIE mainnet accepts `PUSH0` (Shanghai) and `BASEFEE` (London), and rejects `TLOAD`, `TSTORE`, `MCOPY` and `BLOBBASEFEE` with `invalid opcode: opcode 0x5c not defined`. So:

- Compile with `evmVersion: "shanghai"` (our `contracts/hardhat.config.cjs` does).
- `solc` 0.8.25 and later default to Cancun. OpenZeppelin 5.x's `ReentrancyGuardTransient` emits `TSTORE`/`TLOAD`, and Cancun builds can emit `MCOPY`.
- `shadowfork preflight` catches both, statically and with a live deploy dry-run.

## Native components used

| Component | How it is used | Where |
|---|---|---|
| **QIE Oracle** (7 feeds from docs.qie.digital) | Feed health (age vs observed heartbeat, round jumps, non-positive answers), USD valuation in `threshold_usd` rules with a staleness check | `src/core/oracle.ts`, `src/core/engine.ts` |
| **QUSDC** | Watched in the default policy; large-transfer rule; role-holder scan | `policies/qie-ecosystem.yml` |
| **WQIE** | Watched; USD-valued transfer rule via the QIE/USD oracle | `policies/qie-ecosystem.yml` |
| **QIEDEX** (busiest pair `0x73a3...4dfe`, QIEDEX-LP) | `Sync`-based liquidity-drop rule; swaps decoded in the Tx Inspector | `src/core/engine.ts` (`LiquidityWindow`) |
| **QIE mainnet RPC** | Everything | `src/core/rpc.ts` |

Contract addresses for QUSDC, WQIE and the QIEDEX pair were found by indexing mainnet logs and confirmed by reading `symbol()`/`name()` on chain. The oracle addresses come from the official docs.

## Not integrated, and why

- **QIE ID:** the keyed API requires emailing for a key; the public endpoints are rate-limited to 30/min. Not on the critical path.
- **QIE Safe / multisig:** no developer documentation found. `TreasuryGuard` uses `Ownable2Step`, so any multisig can be its owner.
- **QIE Wallet MCP:** QIE already ships one, so we did not build a competing MCP server.
