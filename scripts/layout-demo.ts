import { readFileSync } from "node:fs";
import { compareLayouts, layoutFromExplorer } from "../src/engine/layout.ts";
const onchain = await layoutFromExplorer("0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5");
console.log("deployed QUSDC:", onchain.compiler, onchain.layout.storage.map((v) => `${v.label}@${v.slot}`).join(" "));
for (const v of ["v1", "v2-safe", "v2-bug", "v2-reorder"]) {
  const n = JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${v}.json`, "utf8")).storageLayout;
  const r = compareLayouts(onchain.layout, n);
  console.log(`\n${v}: ${r.compatible ? "COMPATIBLE" : "INCOMPATIBLE"}`); for (const i of r.issues) console.log(`  ${i.severity} ${i.kind}: ${i.detail}`);
}
