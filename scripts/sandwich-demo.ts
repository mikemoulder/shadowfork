import { encodeFunctionData, parseAbi, parseEther } from "viem";
import { QieRpc } from "../src/core/rpc.ts";
import { sandwichExposure } from "../src/engine/sandwich.ts";
const rpc = new QieRpc(undefined, "live");
const me = "0x000000000000000000000000000000000000beef";
const a = parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]);
const path = ["0x0087904d95bee9e5f24dc8852804b547981a9139", "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5"] as const;
for (const [label, min] of [["amountOutMin 0", 0n], ["amountOutMin 5% under quote", 15_900_000n]] as const) {
  const t = Date.now();
  const r = await sandwichExposure(rpc, { from: me, to: "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", value: "0x" + parseEther("100").toString(16), data: encodeFunctionData({ abi: a, functionName: "swapExactETHForTokens", args: [min, [...path], me, 2n ** 40n] }) });
  console.log(`\n== ${label} (${Date.now() - t} ms)\n${r.summary}`);
  for (const c of r.cases) console.log(`  front-run ${(Number(c.frontrun) / 1e18).toFixed(1)} QIE -> victim ${c.victimSucceeds ? (Number(c.victimOut) / 1e6).toFixed(4) : "REVERTS"}, attacker net ${(Number(c.attackerNet) / 1e18).toFixed(3)} QIE`);
}
