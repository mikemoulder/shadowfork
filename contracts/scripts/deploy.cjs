// Deploys PolicyRegistry, TreasuryGuard and GuardedVault, then anchors the default policy.
//
//   npm --prefix contracts run deploy:mainnet     (needs DEPLOYER_PRIVATE_KEY with QIEV3 for gas)
//
// Optional env:
//   SHADOWFORK_GUARDIAN   address allowed to pause (Shadowfork's guardian key). Default: none.
//   GUARD_OWNER         final owner of the guard (a multisig). Default: deployer.
//   POLICY_URI          where the policy text lives. Default: the repo path.

const { ethers, network } = require("hardhat");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

async function main() {
  const [deployer] = await ethers.getSigners();
  const chain = await ethers.provider.getNetwork();
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log(`network ${network.name} chainId ${chain.chainId}`);
  console.log(`deployer ${deployer.address} balance ${ethers.formatEther(bal)}`);
  if (bal === 0n) throw new Error("deployer has no gas. Fund it with QIEV3 first.");

  const out = { network: network.name, chainId: Number(chain.chainId), deployer: deployer.address, deployedAt: new Date().toISOString(), contracts: {}, txs: {} };
  const deploy = async (name, args = []) => {
    const f = await ethers.getContractFactory(name);
    const c = await f.deploy(...args);
    const tx = c.deploymentTransaction();
    await c.waitForDeployment();
    const addr = await c.getAddress();
    out.contracts[name] = addr;
    out.txs[name] = tx.hash;
    console.log(`${name.padEnd(16)} ${addr}  tx ${tx.hash}`);
    return c;
  };

  const registry = await deploy("PolicyRegistry");
  const guard = await deploy("TreasuryGuard", [deployer.address]);
  const vault = await deploy("GuardedVault", [deployer.address, await guard.getAddress()]);

  // Anchor the default policy: same canonical hash the Shadowfork engine computes.
  const repo = path.resolve(__dirname, "../..");
  const policyFile = path.join(repo, "policies/qie-ecosystem.yml");
  const hashJson = execFileSync("npx", ["tsx", "src/cli/main.ts", "policy", "hash", policyFile, "--json"], { cwd: repo, encoding: "utf8" });
  const { policyId, contentHash } = JSON.parse(hashJson);
  const uri = process.env.POLICY_URI || "policies/qie-ecosystem.yml";
  const ptx = await registry.publish(policyId, contentHash, uri);
  await ptx.wait();
  out.policy = { policyId, contentHash, uri, tx: ptx.hash };
  console.log(`policy anchored   ${policyId.slice(0, 18)}... hash ${contentHash.slice(0, 18)}...  tx ${ptx.hash}`);

  // Demo limits on the vault: native coin, 1 per tx, 2 per day, any recipient.
  const ltx = await guard.setLimits(await vault.getAddress(), ethers.ZeroAddress, ethers.parseEther("1"), ethers.parseEther("2"), false, contentHash);
  await ltx.wait();
  out.txs.setLimits = ltx.hash;

  if (process.env.SHADOWFORK_GUARDIAN) {
    const g = await guard.setGuardian(process.env.SHADOWFORK_GUARDIAN, true);
    await g.wait();
    out.txs.setGuardian = g.hash;
    console.log(`guardian set      ${process.env.SHADOWFORK_GUARDIAN}`);
  }
  if (process.env.GUARD_OWNER && process.env.GUARD_OWNER.toLowerCase() !== deployer.address.toLowerCase()) {
    const t = await guard.transferOwnership(process.env.GUARD_OWNER); // Ownable2Step: new owner must accept
    await t.wait();
    out.txs.transferOwnership = t.hash;
    console.log(`ownership offered to ${process.env.GUARD_OWNER} (must call acceptOwnership)`);
  }

  const dir = path.join(__dirname, "../deployments");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${network.name === "hardhat" || network.name === "localhost" ? network.name + ".local" : network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`wrote ${path.relative(repo, file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
