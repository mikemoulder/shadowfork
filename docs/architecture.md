# Architecture

## Shape

One Node process: Fastify API, indexer loop, SQLite (`node:sqlite`, no native build), static dashboard. A long-running poller rules out serverless, and one process means one deploy.

`src/core` holds no server state. The CLI, the server and the GitHub Action all call the same functions, so a finding in the dashboard is byte-for-byte the finding in CI.

## Decisions

```text
Poll eth_getLogs, do not subscribe
  why:        QIE exposes no WebSocket endpoint; eth_subscribe is rejected over HTTP
  instead of: a websocket client that would never connect

Deterministic narrative, no LLM
  why:        every sentence must cite a frame, log or slot; a model can invent a call that did not happen
  instead of: an "AI explanation" a judge cannot verify

Guard returns a reason instead of reverting
  why:        a revert erases the event; GuardedVault emits Blocked(reason) and returns false,
              so the refused attempt is permanently visible on-chain and to the monitor
  instead of: require() that leaves no trace

Guardian can only pause
  why:        the off-chain service holds a hot key; the worst a leaked key can do is freeze, never move funds
  instead of: letting the service unpause, change limits or withdraw

Policies hashed canonically, anchored on-chain
  why:        an alert should be checkable against the rule that existed before it fired.
              The verifier is an auditor reading an incident report
  instead of: writing alerts on-chain (cost, latency, nobody reads them)

dry_run defaults to true
  why:        on-chain responses must be opted into explicitly
```

## Data

```text
watched       address, label, from_block
events        id = chainId:block:logIndex (unique: restarts and re-scans never duplicate)
alerts        dedupe_key unique (per tx+log, per oracle round, or per liquidity window bucket)
checkpoints   one cursor per watched contract, so a newly added contract backfills independently
policies      versioned by content hash; an unchanged hash keeps its version
```

## Indexer loop

1. `head = eth_blockNumber`
2. Group watched contracts by cursor; caught-up contracts share one `eth_getLogs` call
3. Up to 3 windows of 10,000 blocks per group per tick
4. Decode, insert (ignore duplicates), evaluate every policy, raise and dedupe alerts, run actions
5. Advance cursors. Oracle sweep runs on its own 2-minute timer

## Trust boundary

```text
reads    anything (public RPC)
writes   TreasuryGuard.pause(account, alertId) only, guardian key, only when the policy has dry_run: false
never    signs transfers, holds user funds, or puts keys in the browser
```
