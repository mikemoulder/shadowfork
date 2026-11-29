import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { encodeAbiParameters, toFunctionSelector } from "viem";
import { PRIVILEGED_SELECTORS, ROLE_NAMES } from "./abi.ts";
import { profile } from "./bytecode.ts";
import { checkBytecode } from "./compat.ts";
import { evaluateEvent, evaluateOracles, LiquidityWindow, type ChainEvent } from "./engine.ts";
import { canonicalJson, parsePolicy, PolicyError } from "./policy.ts";
import { decodeRevert } from "./trace.ts";
import type { OracleStatus } from "./types.ts";

const PAIR = "0x73a3ccf7da7e473ed2e9994ae764f0e30f4e4dfe";
const TOKEN = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";

const policy = (rules: string, extra = "") =>
  parsePolicy(`version: 1\nname: test-policy\nnetwork: qie-mainnet\n${extra}contracts: ["${PAIR}", "${TOKEN}"]\nrules:\n${rules}`);

const ev = (p: Partial<ChainEvent>): ChainEvent => ({ logIndex: 0, address: TOKEN, block: 100, timestamp: 1_000_000, txHash: "0x" + "ab".repeat(32), ...p });

describe("policy", () => {
  it("hash is stable under key order and formatting", () => {
    const a = parsePolicy(`version: 1\nname: pp\nnetwork: qie-mainnet\nrules:\n  - id: r\n    on: paused\n`);
    const b = parsePolicy(`{"rules":[{"on":"paused","id":"r"}],"network":"qie-mainnet","name":"pp","version":1}`);
    assert.equal(a.contentHash, b.contentHash);
    assert.equal(a.policyId, b.policyId);
  });
  it("hash changes when a threshold changes", () => {
    const a = policy(`  - id: big\n    on: large_transfer\n    threshold: "100"\n`);
    const b = policy(`  - id: big\n    on: large_transfer\n    threshold: "101"\n`);
    assert.notEqual(a.contentHash, b.contentHash);
  });
  it("defaults to dry_run", () => {
    assert.equal(policy(`  - id: r\n    on: paused\n`).policy.dry_run, true);
    assert.equal(policy(`  - id: r\n    on: paused\n`, "dry_run: false\n").policy.dry_run, false);
  });
  it("rejects bad policies with every issue listed", () => {
    try {
      parsePolicy(`version: 2\nname: Bad Name\nnetwork: eth\nrules:\n  - id: x\n    on: nope\n  - id: x\n    on: large_transfer\n    threshold_usd: 5\n`);
      assert.fail("should throw");
    } catch (e) {
      assert.ok(e instanceof PolicyError);
      const msg = e.issues.join("\n");
      for (const needle of ["version", "name", "network", "on must be", "duplicate", "price_feed"]) assert.match(msg, new RegExp(needle));
    }
  });
  it("canonical JSON sorts keys and drops undefined", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: undefined, c: 2 }] }), '{"a":[{"c":2}],"b":1}');
  });
});

describe("engine", () => {
  it("large_transfer in token units, with decimals", async () => {
    const p = policy(`  - id: big\n    on: large_transfer\n    token: "${TOKEN}"\n    threshold: "5000"\n`);
    const ctx = { now: 1_000_000, tokenDecimals: async () => 6, tokenSymbol: async () => "QUSDC" };
    const below = await evaluateEvent(ev({ event: "Transfer", args: { from: "0x1", to: "0x2", value: "4999999999" } }), p, 1, new LiquidityWindow(), ctx);
    const at = await evaluateEvent(ev({ event: "Transfer", args: { from: "0x1", to: "0x2", value: "5000000000" } }), p, 1, new LiquidityWindow(), ctx);
    assert.equal(below.length, 0);
    assert.equal(at.length, 1);
    assert.match(at[0].title, /5,000 QUSDC/);
    assert.ok(at[0].evidence.some((e) => e.kind === "policy" && e.contentHash === p.contentHash));
  });
  it("never values a transfer with a missing price as zero", async () => {
    const p = policy(`  - id: usd\n    on: large_transfer\n    threshold_usd: 100\n    price_feed: QIE\n`);
    const r = await evaluateEvent(ev({ event: "Transfer", args: { from: "0x1", to: "0x2", value: "1" } }), p, 1, new LiquidityWindow(), { now: 1, price: async () => null });
    assert.equal(r.length, 1);
    assert.match(r[0].title, /Price unavailable/);
  });
  it("flags a stale price used for valuation", async () => {
    const p = policy(`  - id: usd\n    on: large_transfer\n    threshold_usd: 100\n    price_feed: QIE\n    max_price_age_seconds: 3600\n`);
    const r = await evaluateEvent(ev({ event: "Transfer", args: { from: "0x1", to: "0x2", value: (1000n * 10n ** 18n).toString() } }), p, 1, new LiquidityWindow(), {
      now: 100_000,
      price: async () => ({ price: 0.17, updatedAt: 100_000 - 7200 }),
      tokenDecimals: async () => 18,
    });
    assert.equal(r.length, 1);
    assert.match(r[0].detail, /STALE/);
  });
  it("liquidity_drop fires once per window when a reserve falls past the threshold", async () => {
    const p = policy(`  - id: liq\n    on: liquidity_drop\n    threshold_percent: 20\n    window_seconds: 300\n`);
    const liq = new LiquidityWindow();
    const sync = (t: number, r0: bigint, i: number) => ev({ address: PAIR, event: "Sync", timestamp: t, logIndex: i, args: { reserve0: r0.toString(), reserve1: "1000" } });
    assert.equal((await evaluateEvent(sync(1000, 1000n, 0), p, 1, liq, { now: 0 })).length, 0);
    assert.equal((await evaluateEvent(sync(1100, 900n, 1), p, 1, liq, { now: 0 })).length, 0); // -10%
    const hit = await evaluateEvent(sync(1200, 700n, 2), p, 1, liq, { now: 0 }); // -30%
    assert.equal(hit.length, 1);
    assert.match(hit[0].title, /30\.0%/);
    const again = await evaluateEvent(sync(1210, 690n, 3), p, 1, liq, { now: 0 });
    assert.equal(again[0].dedupeKey, hit[0].dedupeKey, "same window bucket dedupes");
    // outside the window the old high no longer counts
    assert.equal((await evaluateEvent(sync(1900, 690n, 4), p, 1, liq, { now: 0 })).length, 0);
  });
  it("ownership and role rules respect contract scope", async () => {
    const p = policy(`  - id: own\n    on: ownership_changed\n    contracts: ["${PAIR}"]\n  - id: role\n    on: role_granted\n`);
    const own = ev({ event: "OwnershipTransferred", args: { previousOwner: "0xa", newOwner: "0xb" } });
    assert.equal((await evaluateEvent(own, p, 1, new LiquidityWindow(), { now: 0 })).length, 0, "TOKEN is out of the rule's scope");
    assert.equal((await evaluateEvent({ ...own, address: PAIR }, p, 1, new LiquidityWindow(), { now: 0 })).length, 1);
    const role = await evaluateEvent(ev({ event: "RoleGranted", args: { role: "0x" + "00".repeat(32), account: "0xc", sender: "0xd" } }), p, 1, new LiquidityWindow(), { now: 0 });
    assert.match(role[0].title, /DEFAULT_ADMIN_ROLE/);
  });
  it("oracle_stale dedupes per round", () => {
    const p = policy(`  - id: fresh\n    on: oracle_stale\n    feeds: [QIE]\n    max_age_seconds: 3600\n`);
    const feed = { symbol: "QIE", address: "0x3B", roundId: "5", updatedAt: 0, answer: "1", price: 1, status: "stale" } as OracleStatus;
    const a = evaluateOracles([feed], p, 1, 7200, 1);
    const b = evaluateOracles([feed], p, 1, 9000, 2);
    assert.equal(a.length, 1);
    assert.equal(a[0].dedupeKey, b[0].dedupeKey);
    assert.equal(evaluateOracles([{ ...feed, updatedAt: 7000 }], p, 1, 7200, 1).length, 0);
  });
});

describe("bytecode and compat", () => {
  it("finds dispatcher selectors and dangerous opcodes", () => {
    // PUSH4 0x40c10f19 EQ ... DELEGATECALL SELFDESTRUCT
    const prof = profile("0x6340c10f1914f4ff");
    assert.deepEqual(prof.selectors, ["0x40c10f19"]);
    assert.ok(prof.opcodes.DELEGATECALL && prof.opcodes.SELFDESTRUCT);
  });
  it("does not read PUSH data as opcodes", () => {
    const prof = profile("0x7f" + "ff".repeat(32) + "00"); // PUSH32 0xff.. STOP
    assert.equal(prof.opcodes.SELFDESTRUCT, undefined);
  });
  it("detects an EIP-1167 minimal proxy", () => {
    const t = "bebebebebebebebebebebebebebebebebebebebe";
    assert.equal(profile(`0x363d3d373d3d3d363d73${t}5af43d82803e903d91602b57fd5bf3`).minimalProxyTarget, "0x" + t);
  });
  it("flags the Cancun artifact and passes the Shanghai one", () => {
    const cancun = JSON.parse(readFileSync("fixtures/artifacts/CancunVault.cancun.json", "utf8"));
    const shanghai = JSON.parse(readFileSync("fixtures/artifacts/TreasuryGuard.shanghai.json", "utf8"));
    const bad = checkBytecode(cancun.deployedBytecode);
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.issues.map((i) => i.opcode).sort(), ["TLOAD", "TSTORE"]);
    assert.equal(checkBytecode(shanghai.deployedBytecode).ok, true);
  });
  it("selectors and role ids are derived, not hand-typed", () => {
    assert.equal(PRIVILEGED_SELECTORS[toFunctionSelector("function mint(address,uint256)")].sig, "mint(address,uint256)");
    assert.ok(PRIVILEGED_SELECTORS["0x40c10f19"]);
    assert.equal(ROLE_NAMES["0x9f2df0fed2c77648de5860a4cc508cd0818c85b8b8a1ab4ceeef8d981c8956a6"], "MINTER_ROLE");
  });
});

describe("revert decoding", () => {
  it("decodes Error(string) and Panic(uint256)", () => {
    const err = "0x08c379a0" + encodeAbiParameters([{ type: "string" }], ["insufficient balance"]).slice(2);
    assert.equal(decodeRevert(err), "insufficient balance");
    const panic = "0x4e487b71" + encodeAbiParameters([{ type: "uint256" }], [17n]).slice(2);
    assert.match(decodeRevert(panic)!, /overflow/);
  });
});
