import { QieRpc } from "../src/core/rpc.ts";
const r = new QieRpc(undefined, "live");
const h = "0x29d1f55550a811d1dbe091274f4a92393c3c51191a81ea41e5e6c6399ff66725";
for (const cfg of ['{"diffMode":true}', undefined]) {
  const d: any = await r.call("debug_traceTransaction", [h, { tracer: "prestateTracer", ...(cfg ? { tracerConfig: cfg } : {}) }]);
  console.log(cfg, Object.keys(d), d.post ? Object.keys(d.post) : "", JSON.stringify(d.post ?? {}).slice(0, 300));
}
const c: any = await r.traceCall(h); console.log("logs in frames:", JSON.stringify(c).includes('"logs"'));
