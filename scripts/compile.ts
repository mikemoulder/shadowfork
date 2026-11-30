// Compile a single-file Solidity source with solc-js, mirroring explorer verification settings.
import solc from "solc";
import { readFileSync, writeFileSync } from "node:fs";
const [file, name, evm = "berlin", out] = process.argv.slice(2);
const input = { language: "Solidity", sources: { [file]: { content: readFileSync(file, "utf8") } }, settings: { optimizer: { enabled: false, runs: 200 }, evmVersion: evm, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "storageLayout"] } } } };
const res = JSON.parse(solc.compile(JSON.stringify(input)));
for (const e of res.errors ?? []) if (e.severity === "error") { console.error(e.formattedMessage); process.exit(1); }
const c = res.contracts[file][name];
const art = { contractName: name, abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, deployedBytecode: "0x" + c.evm.deployedBytecode.object, storageLayout: c.storageLayout };
writeFileSync(out, JSON.stringify(art, null, 1));
console.log(`compiled ${name} with solc ${solc.version()} -> ${out} (${(art.deployedBytecode.length - 2) / 2} bytes runtime)`);
