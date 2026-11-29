const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const b32 = (s) => ethers.encodeBytes32String(s);

describe("PolicyRegistry", () => {
  async function deploy() {
    const [alice, bob] = await ethers.getSigners();
    const reg = await (await ethers.getContractFactory("PolicyRegistry")).deploy();
    return { reg, alice, bob, id: ethers.keccak256(ethers.toUtf8Bytes("qie-ecosystem-watch")) };
  }

  it("publishes versions and verifies exact hashes", async () => {
    const { reg, alice, id } = await deploy();
    const h1 = ethers.keccak256(ethers.toUtf8Bytes("v1"));
    const h2 = ethers.keccak256(ethers.toUtf8Bytes("v2"));
    await expect(reg.publish(id, h1, "ipfs://v1")).to.emit(reg, "PolicyPublished").withArgs(id, 1, h1, "ipfs://v1", alice.address);
    await reg.publish(id, h2, "ipfs://v2");
    expect(await reg.versionCount(id)).to.equal(2);
    expect(await reg.verify(id, 1, h1)).to.equal(true);
    expect(await reg.verify(id, 2, h1)).to.equal(false);
    expect(await reg.verify(id, 3, h2)).to.equal(false);
    const [v, latest] = await reg.latest(id);
    expect(v).to.equal(2);
    expect(latest.contentHash).to.equal(h2);
  });

  it("only the first publisher can add versions", async () => {
    const { reg, bob, id } = await deploy();
    await reg.publish(id, ethers.id("a"), "");
    await expect(reg.connect(bob).publish(id, ethers.id("b"), "")).to.be.revertedWithCustomError(reg, "NotPublisher");
  });

  it("rejects an empty or unchanged hash", async () => {
    const { reg, id } = await deploy();
    await expect(reg.publish(id, ethers.ZeroHash, "")).to.be.revertedWithCustomError(reg, "EmptyHash");
    await reg.publish(id, ethers.id("a"), "");
    await expect(reg.publish(id, ethers.id("a"), "")).to.be.revertedWithCustomError(reg, "UnchangedHash");
  });
});

describe("TreasuryGuard + GuardedVault", () => {
  async function deploy() {
    const [owner, guardian, attacker, payee, other] = await ethers.getSigners();
    const guard = await (await ethers.getContractFactory("TreasuryGuard")).deploy(owner.address);
    const vault = await (await ethers.getContractFactory("GuardedVault")).deploy(owner.address, await guard.getAddress());
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    const v = await vault.getAddress();
    const t = await token.getAddress();
    await token.transfer(v, 100_000e6);
    await owner.sendTransaction({ to: v, value: ethers.parseEther("10") });
    await guard.setGuardian(guardian.address, true);
    // 1,000 per tx, 2,500 per day, recipients allowlisted
    await guard.setLimits(v, t, 1_000e6, 2_500e6, true, ethers.id("policy-v1"));
    await guard.setRecipient(v, payee.address, true);
    return { owner, guardian, attacker, payee, other, guard, vault, token, v, t };
  }

  it("allows a withdrawal inside the policy", async () => {
    const { vault, token, payee, t } = await deploy();
    await expect(vault.withdraw(t, payee.address, 500e6)).to.emit(vault, "Withdrawn");
    expect(await token.balanceOf(payee.address)).to.equal(500e6);
  });

  it("blocks over the per-tx cap, records it on-chain, moves nothing", async () => {
    const { vault, token, payee, v, t } = await deploy();
    await expect(vault.withdraw(t, payee.address, 1_001e6)).to.emit(vault, "Blocked").withArgs(v, t, payee.address, 1_001e6, b32("PER_TX_LIMIT"));
    expect(await token.balanceOf(payee.address)).to.equal(0);
  });

  it("blocks a recipient that is not allowlisted", async () => {
    const { vault, other, v, t } = await deploy();
    await expect(vault.withdraw(t, other.address, 10e6)).to.emit(vault, "Blocked").withArgs(v, t, other.address, 10e6, b32("RECIPIENT_NOT_ALLOWED"));
  });

  it("enforces the daily limit and resets the next day", async () => {
    const { vault, guard, payee, v, t } = await deploy();
    await vault.withdraw(t, payee.address, 1_000e6);
    await vault.withdraw(t, payee.address, 1_000e6);
    expect(await guard.remainingToday(v, t)).to.equal(500e6);
    await expect(vault.withdraw(t, payee.address, 600e6)).to.emit(vault, "Blocked").withArgs(v, t, payee.address, 600e6, b32("DAILY_LIMIT"));
    await time.increase(24 * 3600);
    await expect(vault.withdraw(t, payee.address, 600e6)).to.emit(vault, "Withdrawn");
  });

  it("fails closed for a token with no limits configured (including native)", async () => {
    const { vault, payee, v } = await deploy();
    await expect(vault.withdraw(ethers.ZeroAddress, payee.address, 1n)).to.emit(vault, "Blocked").withArgs(v, ethers.ZeroAddress, payee.address, 1n, b32("NOT_CONFIGURED"));
  });

  it("guardian can pause; paused vault blocks every outflow", async () => {
    const { vault, guard, guardian, payee, v, t } = await deploy();
    const alertId = ethers.id("A-1234");
    await expect(guard.connect(guardian).pause(v, alertId)).to.emit(guard, "GuardPaused").withArgs(v, guardian.address, alertId);
    await expect(vault.withdraw(t, payee.address, 1e6)).to.emit(vault, "Blocked").withArgs(v, t, payee.address, 1e6, b32("PAUSED"));
  });

  it("guardian cannot unpause, change limits, allowlist, or add guardians", async () => {
    const { guard, guardian, v, t } = await deploy();
    await guard.connect(guardian).pause(v, ethers.ZeroHash);
    await expect(guard.connect(guardian).unpause(v)).to.be.revertedWithCustomError(guard, "OwnableUnauthorizedAccount");
    await expect(guard.connect(guardian).setLimits(v, t, 0, 0, false, ethers.ZeroHash)).to.be.revertedWithCustomError(guard, "OwnableUnauthorizedAccount");
    await expect(guard.connect(guardian).setRecipient(v, guardian.address, true)).to.be.revertedWithCustomError(guard, "OwnableUnauthorizedAccount");
    await expect(guard.connect(guardian).setGuardian(guardian.address, true)).to.be.revertedWithCustomError(guard, "OwnableUnauthorizedAccount");
  });

  it("a stranger cannot pause or withdraw", async () => {
    const { guard, vault, attacker, v, t } = await deploy();
    await expect(guard.connect(attacker).pause(v, ethers.ZeroHash)).to.be.revertedWithCustomError(guard, "NotGuardian");
    await expect(vault.connect(attacker).withdraw(t, attacker.address, 1)).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
  });

  it("a stranger calling check() only spends their own (unconfigured) allowance", async () => {
    const { guard, attacker, v, t, payee } = await deploy();
    // attacker is msg.sender, so limits[attacker][t] is used: not configured, fails closed
    const [ok, reason] = await guard.connect(attacker).check.staticCall(t, payee.address, 1);
    expect(ok).to.equal(false);
    expect(reason).to.equal(b32("NOT_CONFIGURED"));
    expect(await guard.remainingToday(v, t)).to.equal(2_500e6);
  });

  it("owner unpause restores service", async () => {
    const { guard, vault, guardian, payee, v, t } = await deploy();
    await guard.connect(guardian).pause(v, ethers.ZeroHash);
    await guard.unpause(v);
    await expect(vault.withdraw(t, payee.address, 1e6)).to.emit(vault, "Withdrawn");
  });

  it("preview() matches check() without recording a spend", async () => {
    const { guard, vault, payee, v, t } = await deploy();
    const [ok] = await guard.preview(v, t, payee.address, 1_000e6);
    expect(ok).to.equal(true);
    expect(await guard.remainingToday(v, t)).to.equal(2_500e6);
    await vault.withdraw(t, payee.address, 1_000e6);
    expect(await guard.remainingToday(v, t)).to.equal(1_500e6);
  });

  it("native coin outflows follow their own limits", async () => {
    const { guard, vault, payee, v } = await deploy();
    await guard.setLimits(v, ethers.ZeroAddress, ethers.parseEther("1"), 0, false, ethers.ZeroHash);
    await expect(vault.withdraw(ethers.ZeroAddress, payee.address, ethers.parseEther("1"))).to.emit(vault, "Withdrawn");
    await expect(vault.withdraw(ethers.ZeroAddress, payee.address, ethers.parseEther("2"))).to.emit(vault, "Blocked");
  });
});
