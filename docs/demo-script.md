# Demo script (about 3 minutes)

1. **The gap (20s).** In a terminal: `curl` QIE's public RPC with `debug_traceCall` and get `-32601 not available`. "On QIE you cannot see what a transaction will do before you sign it."
2. **The endpoint (40s).** `npx shadowfork rpc`, then send the same request to it: a full call tree of an unsigned 100-QIE swap through the real QIEDEX router and pair, with logs. Then show `shadowfork_simulate`: asset changes (+16.72 QUSDC) and "QIE bills at least half the gas limit: 500k is billed 250k for 103k of work; use 128,672."
3. **Why you can trust it (40s).** `npx shadowfork replay <swap hash>` ends with "every call frame, output and gas figure matches debug_traceTransaction". Show the verification JSON. Then the finding: "QIE is Paris + PUSH0, not Shanghai. We found it because two factory transactions were off by exactly 2 gas per initcode word."
4. **Upgrade regression (60s).** Web `#/regress`: QUSDC, the "refactored transferFrom" candidate, run on 25 real transactions. A real QIEDEX swap now reverts. Switch to the additive candidate: no behaviour change, only gas-limit warnings. Then in a terminal, `npx hardhat shadowfork:regress` failing the build.
5. **Close (20s).** "Drop-in RPC, CLI, Hardhat plugin, GitHub Action. Verified against the node, transaction by transaction."
