import { QieRpc } from "../src/core/rpc.ts";
import { explainTransaction } from "../src/core/trace.ts";
const r = new QieRpc(undefined, "live");
for (const h of process.argv.slice(2)) {
  const t0 = Date.now(); const e = await explainTransaction(r, h);
  console.log(Date.now() - t0, "ms", JSON.stringify({ ...e, tree: e.tree ? { fn: e.tree.fn, kids: e.tree.children.length } : null }, null, 1).slice(0, 2500));
}
