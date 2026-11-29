// Live guard demo on QIE mainnet, after deploy.cjs. Produces real on-chain evidence that
// Shadowfork then indexes and alerts on:
//   1. deposit 1.2 QIEV3 into GuardedVault
//   2. withdraw 0.5  -> allowed            (Withdrawn)
//   3. withdraw 1.5  -> over per-tx cap    (Blocked PER_TX_LIMIT, nothing moves)
//   4. guardian pause, citing an alert id  (GuardPaused)
//   5. withdraw 0.1  -> paused             (Blocked PAUSED)
//   6. owner unpause, return remaining funds to the deployer
// Cost: gas only (QIE gas is fractions of a cent); the 1.2 QIEV3 comes back.
//
//   npx hardhat run scripts/demo-guard.cjs --network qieMainnet

const { ethers, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

const b32 = (a) => {
  try {
    return ethers.decodeBytes32String(a) || a.slice(0, 10);
  } catch {
    return a.slice(0, 10);
  }
};

async function main() {
  const name = network.name === "hardhat" || network.name === "localhost" ? `${network.name}.local` : network.name;
  const file = path.join(__dirname, "../deployments", `${name}.json`);
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const [owner] = await ethers.getSigners();
  const guard = await ethers.getContractAt("TreasuryGuard", d.contracts.TreasuryGuard);
  const vault = await ethers.getContractAt("GuardedVault", d.contracts.GuardedVault);
  const v = await vault.getAddress();
  const log = [];
  const step = async (label, txp) => {
    const tx = await txp;
    const r = await tx.wait();
    const events = r.logs
      .map((l) => {
        for (const c of [vault, guard]) {
          try {
            const p = c.interface.parseLog(l);
            if (p) return `${p.name}(${p.args.map((a) => (typeof a === "string" && a.startsWith("0x") && a.length === 66 ? b32(a) : a.toString())).join(", ")})`;
          } catch {}
        }
        return null;
      })
      .filter(Boolean);
    console.log(`${label.padEnd(34)} ${tx.hash}  ${events.join(" ")}`);
    log.push({ step: label, tx: tx.hash, events });
  };

  await step("deposit 1.2 QIEV3", owner.sendTransaction({ to: v, value: ethers.parseEther("1.2") }));
  await step("withdraw 0.5 (allowed)", vault.withdraw(ethers.ZeroAddress, owner.address, ethers.parseEther("0.5")));
  await step("withdraw 1.5 (over per-tx cap)", vault.withdraw(ethers.ZeroAddress, owner.address, ethers.parseEther("1.5")));
  await step("guardian pause", guard.pause(v, ethers.id("demo-alert")));
  await step("withdraw 0.1 (while paused)", vault.withdraw(ethers.ZeroAddress, owner.address, ethers.parseEther("0.1")));
  await step("owner unpause", guard.unpause(v));
  await step("withdraw remaining 0.7", vault.withdraw(ethers.ZeroAddress, owner.address, ethers.parseEther("0.7")));

  d.demo = { ranAt: new Date().toISOString(), steps: log };
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  console.log(`recorded in ${path.basename(file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
