# hardhat-shadowfork

QIE checks inside your existing Hardhat workflow, backed by a Shadowfork RPC endpoint.

```js
// hardhat.config.js
require("hardhat-shadowfork");
module.exports = { solidity: "0.8.24", shadowfork: { rpc: "http://127.0.0.1:8545" } };
```

```bash
npx shadowfork rpc &                         # or point at a hosted endpoint
npx hardhat shadowfork:preflight             # every contract: QIE opcode rules + live deploy dry-run
npx hardhat shadowfork:regress --contract QUSDC --address 0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5
```

Both tasks exit non-zero on failure, so they gate CI.
