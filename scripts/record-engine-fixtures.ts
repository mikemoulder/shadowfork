// Records every RPC response the engine tests need, so `npm test` replays them offline.
process.env.SHADOWFORK_MODE = "record";
const { QieRpc } = await import("../src/core/rpc.ts");
const { replayTransaction } = await import("../src/engine/engine.ts");
const { regress } = await import("../src/engine/regress.ts");
const { readFileSync, writeFileSync } = await import("node:fs");
const rpc = new QieRpc(undefined, "record");
const SWAP = "0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0";
const CREATE = "0xf4e11f3f34c4e8dafa89cee34ab3744e81532845807af9667e55e725e0a20a4c";
for (const h of [SWAP, CREATE]) {
  await rpc.call("debug_traceTransaction", [h, { tracer: "callTracer" }]);
  await rpc.getReceipt(h);
  await replayTransaction(rpc, h, { tracer: "callTracer", tracerConfig: { withLog: false } }, { seedFromNode: false });
}
// regression sample: fixed hashes so the test is deterministic
const hashes = ["0xe53a388be786", "0x73407cbb6a30", "0x337ca18cafe1"];
const { historyFor } = await import("../src/engine/regress.ts");
const live = await historyFor(new QieRpc(undefined, "live"), "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5", 30);
const pick = hashes.map((p) => live.find((h) => h.startsWith(p))!).filter(Boolean);
writeFileSync("fixtures/regress-hashes.json", JSON.stringify(pick));
for (const v of ["v1", "v2-bug"]) {
  const art = JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${v}.json`, "utf8"));
  const r = await regress(rpc, { address: "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5", candidateRuntime: art.deployedBytecode, hashes: pick });
  console.log(v, JSON.stringify(r.counts));
}
