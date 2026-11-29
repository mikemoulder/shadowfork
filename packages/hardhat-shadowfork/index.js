// hardhat-shadowfork: QIE checks inside `npx hardhat`.
//
//   npx hardhat shadowfork:preflight                     every compiled contract: will it deploy and run on QIE?
//   npx hardhat shadowfork:regress --contract Token --address 0x...   replay the deployed contract's real
//                                                        history against your local build; fails on behaviour change
//
// Config (hardhat.config.js):  shadowfork: { rpc: "https://<your-shadowfork>/rpc" }
// or env SHADOWFORK_RPC. Default http://127.0.0.1:8545 (run `npx shadowfork rpc` locally).

// Resolve hardhat from the project using the plugin, not from this package.
const { task, types, extendConfig } = require(require.resolve("hardhat/config", { paths: [process.cwd()] }));

extendConfig((config, user) => {
  config.shadowfork = { rpc: process.env.SHADOWFORK_RPC || (user.shadowfork && user.shadowfork.rpc) || "http://127.0.0.1:8545" };
});

let id = 0;
async function call(url, method, params) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

task("shadowfork:preflight", "Check every compiled contract against QIE's EVM rules and dry-run its deployment on QIE mainnet")
  .addOptionalParam("rpc", "Shadowfork RPC URL", undefined, types.string)
  .setAction(async (args, hre) => {
    await hre.run("compile", { quiet: true });
    const url = args.rpc || hre.config.shadowfork.rpc;
    const names = (await hre.artifacts.getAllFullyQualifiedNames()).filter((n) => !n.includes("/mocks/") && !n.startsWith("@openzeppelin") && !n.includes("hardhat/console"));
    let failed = 0;
    for (const fq of names) {
      const a = await hre.artifacts.readArtifact(fq);
      if (!a.bytecode || a.bytecode === "0x") continue; // interfaces, abstract contracts
      const r = await call(url, "shadowfork_preflight", [{ bytecode: a.bytecode, deployedBytecode: a.deployedBytecode, abi: a.abi }]);
      const live = r.liveDeploy ? (r.liveDeploy.ok ? `deploy dry-run ok, ~${r.liveDeploy.gasEstimate} gas` : `deploy dry-run FAILED: ${r.liveDeploy.error}`) : `static only (${r.liveSkipped})`;
      console.log(`${r.ok ? "PASS" : "FAIL"}  ${a.contractName.padEnd(28)} ${live}`);
      for (const i of r.static.issues) console.log(`      ${i.opcode} (${i.eip}) at pc ${i.pcs.slice(0, 3).join(", ")}: rejected by QIE`);
      if (r.static.hint) console.log(`      fix: ${r.static.hint}`);
      if (!r.ok) failed++;
    }
    if (failed) throw new Error(`${failed} contract(s) will not run on QIE`);
  });

task("shadowfork:regress", "Replay a deployed contract's real QIE history against your local build")
  .addParam("contract", "Contract name in this project", undefined, types.string)
  .addParam("address", "Deployed address on QIE (for EIP-1967 proxies, the proxy)", undefined, types.string)
  .addOptionalParam("limit", "How many recent transactions to replay", 25, types.int)
  .addOptionalParam("rpc", "Shadowfork RPC URL", undefined, types.string)
  .setAction(async (args, hre) => {
    await hre.run("compile", { quiet: true });
    const url = args.rpc || hre.config.shadowfork.rpc;
    const a = await hre.artifacts.readArtifact(args.contract);
    console.log(`Replaying the last ${args.limit} transactions of ${args.address} against local ${a.contractName} (${(a.deployedBytecode.length - 2) / 2} bytes)...`);
    const r = await call(url, "shadowfork_regress", [args.address, a.deployedBytecode, { limit: args.limit }]);
    for (const c of r.cases) if (c.verdict !== "identical") console.log(`  ${c.verdict.padEnd(27)} ${c.hash}  ${c.details[0] || ""}`);
    const broken = r.counts["behaviour-changed"] + r.counts["now-reverts"] + r.counts["now-succeeds"];
    console.log(`${r.sampled} replayed, baseline matched chain ${r.baselineFidelity.matchedChain}/${r.baselineFidelity.checked}: ${r.counts.identical} identical, ${r.counts["gas-only"]} gas-only, ${r.counts["exceeds-original-gas-limit"]} exceed original gas limit, ${broken} behaviour changes. Gas ${r.gas.deltaPct >= 0 ? "+" : ""}${r.gas.deltaPct.toFixed(2)}%`);
    if (broken) throw new Error(`upgrade changes behaviour on ${broken} real transaction(s)`);
  });
