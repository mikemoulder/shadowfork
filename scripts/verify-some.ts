import { QieRpc } from "../src/core/rpc.ts";
import { verifyTx } from "../src/engine/verify.ts";
const rpc = new QieRpc(undefined, "live");
for (const h of process.argv.slice(2)) { const t = (await rpc.getTransaction(h))!; const v = await verifyTx(rpc, t, { seedFromNode: false }); console.log(v.ok ? "MATCH" : "DIFF ", h.slice(0, 14), v.frames, v.mismatches.join("; ")); }
