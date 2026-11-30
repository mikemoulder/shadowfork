// Engine tests. They replay RPC responses recorded from QIE mainnet (fixtures/rpc), so they
// run offline and deterministically, and they compare our EVM against what the QIE node said.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { QieRpc } from "../core/rpc.ts";
import { qieCharged, replayTransaction } from "./engine.ts";
import { regress } from "./regress.ts";
import { gasAdvice } from "./simulate.ts";
import type { CallFrameOut } from "./tracer.ts";
import { diffTraces } from "./verify.ts";

const rpc = new QieRpc(undefined, "fixture");
const SWAP = "0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0";
const CREATE = "0xf4e11f3f34c4e8dafa89cee34ab3744e81532845807af9667e55e725e0a20a4c";
const QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
// ERC-4337 handleOps from a passkey wallet: needs QIE's P256VERIFY precompile at 0x100, priced
// 3,450 gas and NOT pre-warmed. Without it the wallet falls back to a Solidity verifier and reverts.
const PASSKEY = "0xe2f3a68ed5258453c3f142b5457b95071812f08bf00f20b5a5df7ddad33716d5";

describe("engine: independent re-execution of recorded mainnet transactions", () => {
  for (const [name, hash] of [
    ["QIEDEX swap (router -> pair -> 2 tokens)", SWAP],
    ["factory deploying two contracts (CREATE inside CREATE)", CREATE],
    ["passkey wallet user operation (P256VERIFY precompile at 0x100)", PASSKEY],
  ] as const) {
    it(`${name}: every frame matches the node's callTracer, and billed gas matches the receipt`, async () => {
      const ours = await replayTransaction(rpc, hash, { tracer: "callTracer", tracerConfig: { withLog: false } }, { seedFromNode: false });
      const node = await rpc.call<CallFrameOut>("debug_traceTransaction", [hash, { tracer: "callTracer" }]);
      const receipt = (await rpc.getReceipt(hash))!;
      assert.deepEqual(diffTraces(ours.callTrace!, node), []);
      assert.equal(ours.qieGasCharged, Number(receipt.gasUsed));
      assert.equal(ours.logs.length, receipt.logs.length);
    });
  }

  it("contract creation gas only matches with EIP-3860 OFF (QIE does not meter initcode)", async () => {
    process.env.SHADOWFORK_EVM_RULES = "shanghai";
    try {
      const ours = await replayTransaction(rpc, CREATE, { tracer: "callTracer", tracerConfig: { withLog: false } }, { seedFromNode: false });
      const node = await rpc.call<CallFrameOut>("debug_traceTransaction", [CREATE, { tracer: "callTracer" }]);
      const diffs = diffTraces(ours.callTrace!, node);
      assert.ok(diffs.some((d) => d.includes("gasUsed")), "standard Shanghai rules should disagree with QIE");
    } finally {
      delete process.env.SHADOWFORK_EVM_RULES;
    }
  });
});

describe("QIE fee model", () => {
  it("bills max(gasUsed, gasLimit/2)", () => {
    assert.equal(qieCharged(110_162n, 2_500_000n), 1_250_000n);
    assert.equal(qieCharged(111_004n, 126_204n), 111_004n);
  });
  it("gas advice keeps the bill at gasUsed with headroom", () => {
    const g = gasAdvice(102_937, 500_000);
    assert.equal(g.chargedAtRequestedLimit, 250_000);
    assert.equal(g.chargedAtRecommended, 102_937);
    assert.ok(g.recommendedLimit >= 102_937 && g.recommendedLimit <= 2 * 102_937);
  });
});

describe("upgrade regression on recorded QUSDC history", () => {
  const hashes = JSON.parse(readFileSync("fixtures/regress-hashes.json", "utf8")) as string[];
  const art = (v: string) => JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${v}.json`, "utf8")).deployedBytecode as string;

  it("recompiled deployed source: identical on every transaction", async () => {
    const r = await regress(rpc, { address: QUSDC, candidateRuntime: art("v1"), hashes });
    assert.equal(r.counts.identical, hashes.length);
    assert.equal(r.baselineFidelity.matchedChain, hashes.length);
  });

  it("buggy transferFrom: the real QIEDEX swap now reverts, plain transfers are unaffected", async () => {
    const r = await regress(rpc, { address: QUSDC, candidateRuntime: art("v2-bug"), hashes });
    const swap = r.cases.find((c) => c.hash.startsWith("0xe53a388b"))!;
    assert.equal(swap.verdict, "now-reverts");
    assert.match(swap.details[0], /transferFrom failed/);
    const transfer = r.cases.find((c) => c.hash.startsWith("0x73407cbb"))!;
    assert.equal(transfer.verdict, "identical");
  });
});

describe("storage layout check", () => {
  const layout = (v: string) => JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${v}.json`, "utf8")).storageLayout;
  it("an additive upgrade keeps every slot", async () => {
    const { compareLayouts } = await import("./layout.ts");
    assert.equal(compareLayouts(layout("v1"), layout("v2-safe")).compatible, true);
  });
  it("reordering the parents moves every variable", async () => {
    const { compareLayouts } = await import("./layout.ts");
    const r = compareLayouts(layout("v1"), layout("v2-reorder"));
    assert.equal(r.compatible, false);
    assert.ok(r.issues.some((i) => i.kind === "moved" && i.label === "_balances"));
  });
});
