import { readFileSync } from "node:fs";
import { QieRpc } from "../src/core/rpc.ts";
import { regress } from "../src/engine/regress.ts";
const rpc = new QieRpc(undefined, "live");
const [variant = "v2-bug", n = "20"] = process.argv.slice(2);
const art = JSON.parse(readFileSync(`fixtures/qusdc/QUSDC.${variant}.json`, "utf8"));
const t0 = Date.now();
const r = await regress(rpc, { address: "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5", candidateRuntime: art.deployedBytecode, limit: Number(n), onCase: (c) => console.log(c.verdict.padEnd(18), c.hash.slice(0, 14), c.selector, c.details.slice(0, 2).join(" | ")) });
console.log(JSON.stringify({ counts: r.counts, gas: r.gas, fidelity: r.baselineFidelity, ms: Date.now() - t0 }));
