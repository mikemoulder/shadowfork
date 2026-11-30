import { encodeFunctionData, parseAbi, parseEther } from "viem";
import { QieRpc } from "../src/core/rpc.ts";
import { traceCall } from "../src/engine/engine.ts";
import { explainFailure } from "../src/engine/explain.ts";
const rpc = new QieRpc(undefined, "live");
const head = await rpc.blockNumber();
const me = "0x000000000000000000000000000000000000beef";
const ROUTER = "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", WQIE = "0x0087904d95bee9e5f24dc8852804b547981a9139", QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
const a = parseAbi(["function transfer(address,uint256) returns (bool)", "function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]);
const cases = [
  ["QUSDC transfer, no balance", { from: me, to: QUSDC, data: encodeFunctionData({ abi: a, functionName: "transfer", args: [ROUTER, 1000000n] }) }],
  ["swap past its deadline", { from: me, to: ROUTER, value: "0x" + parseEther("1").toString(16), data: encodeFunctionData({ abi: a, functionName: "swapExactETHForTokens", args: [0n, [WQIE, QUSDC], me, 1n] }) }],
  ["swap with impossible minimum", { from: me, to: ROUTER, value: "0x" + parseEther("1").toString(16), data: encodeFunctionData({ abi: a, functionName: "swapExactETHForTokens", args: [10n ** 18n, [WQIE, QUSDC], me, 2n ** 40n] }) }],
] as const;
for (const [label, call] of cases) {
  const r = await traceCall(rpc, call as never, head, { tracer: "callTracer" }, { [me]: { balance: "0x" + parseEther("10").toString(16) } });
  console.log(`\n== ${label}: ${r.status}`); console.log((await explainFailure(r.callTrace)).summary);
}
