---
title: QIE rules
summary: How QIE mainnet differs from the EVM most tools assume, measured on chain.
---
# QIE rules

Each rule below was measured on QIE mainnet (chain 1990). `npx shadowfork probe` re-runs the probes.

## EVM ruleset: Paris and PUSH0

| Feature | On QIE | Evidence |
|---|---|---|
| PUSH0 (EIP-3855) | yes | runs in an `eth_call` deploy simulation |
| Initcode metering (EIP-3860) | no | two factory transactions were 2 gas per initcode word off with it on, and matched with it off; a 50,000-byte initcode is accepted |
| Warm coinbase (EIP-3651) | no | `BALANCE(COINBASE)` costs 2,606 gas, the cold price |
| TSTORE, TLOAD, MCOPY, BLOBBASEFEE | no | `invalid opcode: opcode 0x5c not defined` |
| P256VERIFY precompile at `0x100` (RIP-7212) | yes, 3,450 gas, not pre-warmed | passkey wallets' ERC-4337 `handleOps` call it; the node charges 3,450 plus the cold account price (2,600) on first use. Found by the hourly verification on the Status page |

Compile for QIE with `evmVersion: "shanghai"` or older. `npx shadowfork preflight artifact.json` checks a build.

## Fees

QIE bills `max(gasUsed, gasLimit / 2)`. Keep the gas limit within twice the gas used.

## Node behaviour

| Behaviour | Effect |
|---|---|
| No `debug_traceCall`, `eth_simulateV1`, `eth_createAccessList` or WebSocket | Shadowfork serves the first two; poll instead of subscribing |
| `tracerConfig` must be a JSON string | An object returns `-32602` |
| `withLog` and `diffMode` are silently ignored | The reply has a different shape from the one requested |
| `prestateTracer` reports the sender before fees | Balance high by gas limit times fee cap, nonce one low |
| `eth_getLogs` is capped at 10,000 blocks | Page longer ranges |
| The top frame's `gasUsed` is execution gas | No intrinsic gas, before refunds |
| Archive state at least 5 million blocks deep | Historical `eth_call` and replays work |
| Blocks are final when produced | No reorg handling needed |
