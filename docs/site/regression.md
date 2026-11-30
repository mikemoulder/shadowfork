---
title: Upgrade regression
summary: Replay a deployed contract's real QIE history against your new bytecode and see what changes.
---
# Upgrade regression

```bash
npx shadowfork regress 0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5 artifacts/QUSDC.json --limit 25 --fail
```

## How it works

1. History: the contract's recent transactions from the QIE explorer's `txlist`, plus every transaction that emitted one of its logs (internal calls, such as a router pulling tokens).
2. For each transaction, the pre-state is loaded once.
3. The transaction runs twice from that identical state: with the deployed code, and with the candidate's runtime bytecode installed at the same address. For an EIP-1967 proxy, the candidate replaces the implementation.
4. The baseline run is compared with what happened on chain (status and logs). A baseline that does not match is excluded, so simulator error never becomes a verdict.
5. The two runs are compared: status, return data, every event, every storage write and balance change. Fee flows to the sender and the block's coinbase are excluded.

## Verdicts

| Verdict | Meaning |
|---|---|
| identical | Same behaviour and same gas |
| gas only | Same behaviour, different gas |
| needs more gas | Fails at its original gas limit, behaves the same with more. Wallets size limits from `eth_estimateGas` against the old code, and the 63/64 call-gas rule narrows the margin |
| behaviour changed | Return data, events or storage differ |
| now reverts, now succeeds | The status flipped |
| skipped | The baseline did not match the chain |

`--fail` exits with code 1 on any behaviour change, now reverts or now succeeds.

## Example: QUSDC

QUSDC's verified source, recompiled with its verified settings (solc 0.8.20, Berlin, optimizer off), matches the deployed bytecode apart from metadata.

| Candidate | Result on recent history |
|---|---|
| The recompiled source | every transaction identical |
| `version()` and `mintBatch()` added | no behaviour change; some transactions need more gas than their original limit |
| `transferFrom` spending the allowance of `to` instead of the caller | QIEDEX router swaps now revert with `TransferHelper::transferFrom: transferFrom failed`; calls where the spender is the recipient are unaffected |

The three candidates are in `fixtures/qusdc/`.
