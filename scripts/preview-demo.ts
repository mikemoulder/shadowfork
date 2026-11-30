import { encodeFunctionData, parseAbi, parseEther, maxUint256 } from "viem";
import { QieRpc } from "../src/core/rpc.ts";
import { previewTransaction } from "../src/engine/preview.ts";
const rpc = new QieRpc(undefined, "live");
const me = "0x000000000000000000000000000000000000beef";
const ROUTER = "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", WQIE = "0x0087904d95bee9e5f24dc8852804b547981a9139", QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
const a = parseAbi(["function approve(address,uint256) returns (bool)", "function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]);
const ov = { [me]: { balance: "0x" + parseEther("1000").toString(16) } };
for (const [label, call] of [
  ["swap", { from: me, to: ROUTER, value: "0x" + parseEther("100").toString(16), gas: "0x7a120", data: encodeFunctionData({ abi: a, functionName: "swapExactETHForTokens", args: [0n, [WQIE, QUSDC], me, 2n ** 40n] }) }],
  ["unlimited approve to an EOA", { from: me, to: QUSDC, data: encodeFunctionData({ abi: a, functionName: "approve", args: ["0x000000000000000000000000000000000000dEaD", maxUint256] }) }],
] as const) {
  const p = await previewTransaction(rpc, call as never, undefined, ov);
  console.log(`\n== ${label}\n${p.summary}`); for (const w of p.warnings) console.log(`  [${w.level}] ${w.title}: ${w.detail.slice(0, 120)}`);
  console.log("  contracts:", p.contracts.map((c) => `${c.name ?? c.address}${c.verified ? "" : " (unverified)"}`).join(", "), "| fee", p.fee.feeQie, "QIE ~$" + p.fee.feeUsd?.toFixed(6));
}
