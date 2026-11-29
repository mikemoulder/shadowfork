import { QieRpc } from "../src/core/rpc.ts";
import { scanContract } from "../src/core/scan.ts";
import { allFeeds } from "../src/core/oracle.ts";
const r = new QieRpc(undefined, "live");
for (const a of ["0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5","0x73a3ccf7da7e473ed2e9994ae764f0e30f4e4dfe","0x0087904d95bee9e5f24dc8852804b547981a9139","0x4bb7012Fbc79fE4Ae9B664228977b442b385500d","0xd821bdf78adecfd22974bd6ca7c871778e81925b"]) {
  const s = await scanContract(r, a, { resolveSignatures: false });
  console.log(a, s.kind, s.grade, s.score, s.owner, s.ownerKind, JSON.stringify(s.token), s.selectors.length, JSON.stringify(s.dangerousOpcodes), s.findings.map(f => `${f.severity}:${f.title}`).join(" | "));
}
const t0=Date.now(); const f = await allFeeds(r); console.log(Date.now()-t0,"ms");
for (const x of f) console.log(x.symbol, x.price, x.status, x.ageSec, "hb", x.observedHeartbeatSec, "n", x.updatesObserved, x.lastChangePct?.toFixed(3));
