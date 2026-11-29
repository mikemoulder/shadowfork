// Usage: tsx scripts/verify-engine.ts [count] [seed|lazy]
import { writeFileSync, mkdirSync } from "node:fs";
import { QieRpc } from "../src/core/rpc.ts";
import { sampleTransactions, verifyTx } from "../src/engine/verify.ts";
const rpc = new QieRpc(undefined, "live");
const count = Number(process.argv[2] ?? 30);
const mode = (process.argv[3] ?? "lazy") as "seed" | "lazy";
const head = await rpc.blockNumber();
const txs = await sampleTransactions(rpc, head - 5, count, 20000);
console.log(`sampled ${txs.length} mainnet txs below block ${head - 5} (mode: ${mode})`);
const results = [];
for (const t of txs) {
  const v = await verifyTx(rpc, t, { seedFromNode: mode === "seed" });
  results.push(v);
  console.log(`${v.ok ? "MATCH" : "DIFF "} ${t.hash.slice(0, 14)} block ${v.block} frames ${v.frames} ${v.ms}ms ${v.ok ? "" : v.mismatches.slice(0, 3).join("; ")}`);
}
const ok = results.filter((r) => r.ok).length;
const frames = results.reduce((s, r) => s + r.frames, 0);
console.log(`\n${ok}/${results.length} transactions match the node exactly (${frames} call frames compared)`);
mkdirSync("docs/verification", { recursive: true });
writeFileSync(`docs/verification/engine-${mode}.json`, JSON.stringify({ ranAt: new Date().toISOString(), headBlock: head, mode, matched: ok, total: results.length, framesCompared: frames, results }, null, 2));
