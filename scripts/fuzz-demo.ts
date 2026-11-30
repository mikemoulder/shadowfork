import { readFileSync } from "node:fs";
import { QieRpc } from "../src/core/rpc.ts";
import { fuzzToken } from "../src/engine/fuzz.ts";
const rpc = new QieRpc(undefined, "live");
const QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
for (const v of ["deployed", "v2-bug", "v2-reorder"]) {
  const runtime = v === "deployed" ? undefined : JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${v}.json`, "utf8")).deployedBytecode;
  const r = await fuzzToken(rpc, QUSDC, { candidateRuntime: runtime, sequences: 6, steps: 12, seed: 42 });
  console.log(`\n== ${v}: ${r.stepsRun} steps in ${r.ms} ms, ${r.violations.length} violations`, JSON.stringify(r.invariants));
  for (const x of r.violations.slice(0, 3)) console.log(`  [${x.invariant}] seq ${x.sequence} step ${x.step}: ${x.op} -> ${x.detail}`);
}
