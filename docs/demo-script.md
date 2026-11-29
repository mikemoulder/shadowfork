# Demo script (about 3 minutes)

1. **Monitor** (`#/`): live head block, 7 QIE Oracle feeds. Point at QIE/USD: "34 hours stale, while this feed's own history says it normally updates within minutes. Any protocol reading it without checking `updatedAt` is pricing on yesterday's data." Click the alert to show its evidence: oracle round, policy rule, content hash.
2. **Tx Inspector**: open a recent QIEDEX swap from the list. Narrative, then call tree (router, `getReserves`, `transferFrom`, pair `swap`, token `transfer`), then storage diff. "This is `debug_traceTransaction` on QIE's public RPC. We found it works, and that it wants its config as a string."
3. **Contract Scan** QUSDC: grade B, `DEFAULT_ADMIN_ROLE` held by one EOA, verified with `hasRole()` at the current block, deployment block found by binary search over archive state.
4. **Deploy Preflight**: click the Cancun sample. TSTORE/TLOAD flagged, then the live dry-run: QIE itself answers `invalid opcode 0x5c`. Click the Shanghai sample: pass. "This contract passes every local test and still can't deploy on QIE."
5. **Policies**: edit a threshold and the hash changes; reorder keys and it doesn't. Point at the anchor line (registry verification).
6. **Terminal**: `npm run e2e:local` shows the guard blocking, the alert, the guardian pause, and the guardian's `unpause()` being refused. Close on `shadowfork scan ... --fail-on high` as a CI gate.
