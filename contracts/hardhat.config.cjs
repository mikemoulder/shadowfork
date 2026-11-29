require("@nomicfoundation/hardhat-toolbox");
require("../packages/hardhat-shadowfork");
require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const key = process.env.DEPLOYER_PRIVATE_KEY;
const accounts = key ? [key] : [];

/** QIE mainnet is a Shanghai-level EVM (TSTORE/MCOPY are rejected), so never target Cancun. */
module.exports = {
  solidity: {
    compilers: [{ version: "0.8.24", settings: { evmVersion: "shanghai", optimizer: { enabled: true, runs: 500 } } }],
    // Demo upgrade candidate for QUSDC: built with the same settings the live token was verified with.
    overrides: { "contracts/demo/QUSDCv2.sol": { version: "0.8.20", settings: { evmVersion: "berlin", optimizer: { enabled: false, runs: 200 } } } },
  },
  networks: {
    hardhat: { hardfork: "shanghai" },
    qieMainnet: { url: process.env.QIE_RPC_URL || "https://rpc1mainnet.qie.digital/", chainId: 1990, accounts },
    qieTestnet: { url: "https://rpc1testnet.qie.digital/", chainId: 1983, accounts },
  },
  etherscan: {
    apiKey: { qieMainnet: "none" },
    customChains: [{ network: "qieMainnet", chainId: 1990, urls: { apiURL: "https://mainnet.qie.digital/api", browserURL: "https://mainnet.qie.digital" } }],
  },
  sourcify: { enabled: false },
  shadowfork: { rpc: process.env.SHADOWFORK_RPC || "http://127.0.0.1:8787/rpc" },
};
