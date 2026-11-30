import { encodeFunctionData, parseAbi, parseEther } from "viem";
import { QieRpc } from "../src/core/rpc.ts";
import { traceCall } from "../src/engine/engine.ts";
const rpc = new QieRpc(undefined, "live");
const me = "0x000000000000000000000000000000000000beef";
const a = parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]);
const call = { from: me, to: "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", value: "0x" + parseEther("100").toString(16), gas: "0x7a120", data: encodeFunctionData({ abi: a, functionName: "swapExactETHForTokens", args: [0n, ["0x0087904d95bee9e5f24dc8852804b547981a9139", "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5"], me, 2n ** 40n] }) };
const ov = { [me]: { balance: "0x" + parseEther("1000").toString(16) } };
const head = await rpc.blockNumber();
for (const [label, block] of [["cold, no hints", head - 30], ["same block again (block cache)", head - 30], ["new block, learned prefetch", head - 10], ["new block, prefetch off", head - 5]] as const) {
  if (label.includes("off")) process.env.SHADOWFORK_PREFETCH = "0";
  const t = Date.now(); const r = await traceCall(rpc, call, block, { tracer: "callTracer" }, ov);
  console.log(`${label.padEnd(34)} ${String(Date.now() - t).padStart(5)} ms  fetched ${r.fork.accountFetches} acc + ${r.fork.storageFetches} slots lazily, status ${r.status}`);
}
