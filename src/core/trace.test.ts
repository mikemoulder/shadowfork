import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QieRpc } from "./rpc.ts";
import { explainTransaction } from "./trace.ts";

process.env.SHADOWFORK_SIGNATURE_LOOKUP = "0";

// Replays a real QIEDEX swap recorded from QIE mainnet (fixtures/rpc), so this runs offline.
describe("explainTransaction (recorded mainnet swap)", () => {
  it("decodes the router -> pair -> token call tree, flows and state diff", async () => {
    const rpc = new QieRpc(undefined, "fixture");
    const e = await explainTransaction(rpc, "0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0");
    assert.equal(e.status, "success");
    assert.equal(e.block, 12264855);
    assert.equal(e.call.fn, "swapExactTokensForTokens");
    assert.equal(e.frameCount, 7);
    assert.equal(e.maxDepth, 2);
    const fns = [] as string[];
    const walk = (f: NonNullable<typeof e.tree>) => { fns.push(f.fn ?? "?"); f.children.forEach(walk); };
    walk(e.tree!);
    assert.deepEqual(fns, ["swapExactTokensForTokens", "getReserves", "transferFrom", "swap", "transfer", "balanceOf", "balanceOf"]);
    assert.deepEqual(e.transfers.map((t) => `${t.formatted} ${t.symbol}`), ["0.007 WQIE", "0.001174 QUSDC"]);
    assert.deepEqual(e.logs.map((l) => l.event), ["Transfer", "Transfer", "Sync", "Swap"]);
    assert.ok(e.stateChanges.length >= 3);
    assert.equal(e.source, "fixture");
  });
});
