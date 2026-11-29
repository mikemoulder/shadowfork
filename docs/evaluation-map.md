# Evaluation map

Where each judging criterion is answered, with the evidence a judge can open.

| Criterion | Evidence |
|---|---|
| Originality and innovation | QIE-specific findings no generic tool reports: Shanghai-only EVM preflight (`src/core/compat.ts`), tracer quirks (`docs/qie-integration.md`), heartbeat-relative oracle staleness (`src/core/oracle.ts`), policy hashes anchored on-chain (`contracts/contracts/PolicyRegistry.sol`) |
| Real-world usefulness | It found real issues on mainnet: stale QIE/USD and XAUt feeds, single-key admin on QUSDC, a deploy-breaking compiler default. Runs as a CI gate (`action.yml`) |
| Technical implementation | Paged indexer with per-contract cursors and dedupe, call-tree decoder, bytecode disassembler, archive binary search, fail-closed on-chain guard with separation of powers; 18 engine + 15 contract tests + an end-to-end script (`scripts/e2e-local.ts`) |
| Product quality and UX | Dashboard with loading, empty and error states and live SSE updates; every finding links to its evidence; downloadable incident report (`web/src/pages/AlertPage.tsx`) |
| QIE ecosystem integration | QIE Oracle (all 7 feeds), QUSDC, WQIE, QIEDEX pair, QIE RPC debug namespace (`docs/qie-integration.md`) |
| User adoption potential | Zero-config: no API keys, `npm start` indexes mainnet. CLI and GitHub Action fit an existing Hardhat/Foundry workflow |
