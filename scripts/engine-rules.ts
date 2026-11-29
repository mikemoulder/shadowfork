// The same opcode probes, run on QIE mainnet and in our engine: they must agree.
import { QieRpc } from "../src/core/rpc.ts";
import { traceCall } from "../src/engine/engine.ts";
const rpc = new QieRpc(undefined, "live");
const head = await rpc.blockNumber();
const probes: [string, string][] = [["coinbase BALANCE gas", "0x5a4131505a900360005260206000f3"], ["PUSH0", "0x5f5ff3"], ["TSTORE", "0x60015f5d5f5cf3"], ["MCOPY", "0x602060005f5e60205ff3"], ["initcode 50k", "0x" + "00".repeat(50000)]];
for (const [name, data] of probes) {
  let node: string, ours: string;
  try { node = await rpc.call<string>("eth_call", [{ data, gas: "0x2000000" }, "0x" + head.toString(16)]); } catch (e) { node = "error"; }
  const r = await traceCall(rpc, { data, gas: "0x2000000" }, head, { tracer: "callTracer" });
  ours = r.status === "success" ? r.returnValue : "error";
  console.log(node === ours ? "AGREE" : "DISAGREE", name.padEnd(22), "node", node.slice(0, 70), "| ours", ours.slice(0, 70), r.error ?? "");
}
