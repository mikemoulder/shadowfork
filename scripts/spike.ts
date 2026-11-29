import { QieRpc } from "../src/core/rpc.ts";
const r = new QieRpc(undefined, "live");
const h = "0x29d1f55550a811d1dbe091274f4a92393c3c51191a81ea41e5e6c6399ff66725";
const d = await r.tracePrestateDiff(h); console.log(JSON.stringify(d).slice(0, 700));
const c = await r.traceCall(h); console.log(JSON.stringify(c).slice(0, 600));
const logs = await r.getLogs({ fromBlock: (await r.blockNumber()) - 25000, toBlock: await r.blockNumber(), address: "0x73a3ccf7da7e473ed2e9994ae764f0e30f4e4dfe" }); console.log("pair logs", logs.length);
