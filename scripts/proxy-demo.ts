// Demo: things QIE's public RPC cannot do, done through Shadowfork RPC.
import { encodeFunctionData, parseAbi, parseEther } from "viem";
const URL = process.env.SHADOWFORK_RPC ?? "http://127.0.0.1:8546";
const QIE = "https://rpc1mainnet.qie.digital/";
const rpc = async (url: string, method: string, params: unknown[]) => (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any;
const ROUTER = "0x08cd2e72e156d8563b4351eb4065c262a9f553ef", WQIE = "0x0087904d95bee9e5f24dc8852804b547981a9139", QUSDC = "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5";
const me = "0x000000000000000000000000000000000000beef";
const data = encodeFunctionData({ abi: parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]), args: [0n, [WQIE, QUSDC], me, 2n ** 40n] });
const call = { from: me, to: ROUTER, value: "0x" + parseEther("100").toString(16), data, gas: "0x7a120" };
const overrides = { [me]: { balance: "0x" + parseEther("1000").toString(16) } };

console.log("1) QIE public RPC, debug_traceCall:");
console.log("  ", JSON.stringify((await rpc(QIE, "debug_traceCall", [call, "latest", { tracer: "callTracer" }])).error));
console.log("2) Shadowfork RPC, debug_traceCall with stateOverrides (swap 100 QIE for QUSDC on QIEDEX, unsigned):");
const t0 = Date.now();
const r = await rpc(URL, "debug_traceCall", [call, "latest", { tracer: "callTracer", tracerConfig: { withLog: true }, stateOverrides: overrides }]);
const flat = (f: any, d = 0) => { console.log("   " + "  ".repeat(d) + `${f.type} ${f.to} ${f.input.slice(0, 10)} gasUsed=${BigInt(f.gasUsed)} logs=${f.logs?.length ?? 0} ${f.error ?? ""}`); (f.calls ?? []).forEach((c: any) => flat(c, d + 1)); };
if (r.error) console.log(r.error); else flat(r.result);
console.log(`   (${Date.now() - t0} ms)`);
console.log("3) Shadowfork RPC, shadowfork_simulate (asset changes + QIE gas advice):");
const s = (await rpc(URL, "shadowfork_simulate", [call, "latest", { stateOverrides: overrides }])).result;
console.log("   status", s?.status, "| gas", JSON.stringify(s?.gas));
for (const a of s?.assetChanges ?? []) console.log(`   ${a.account} ${a.formatted ?? a.delta} ${a.symbol ?? a.asset}`);
console.log("4) eth_simulateV1: deposit 5 QIE into WQIE, then transfer 2 WQIE, in one simulated block:");
const wq = parseAbi(["function deposit() payable", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const sim = await rpc(URL, "eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: overrides, calls: [
  { from: me, to: WQIE, value: "0x" + parseEther("5").toString(16), data: encodeFunctionData({ abi: wq, functionName: "deposit" }) },
  { from: me, to: WQIE, data: encodeFunctionData({ abi: wq, functionName: "transfer", args: ["0x000000000000000000000000000000000000cafe", parseEther("2")] }) },
  { from: me, to: WQIE, data: encodeFunctionData({ abi: wq, functionName: "balanceOf", args: [me] }) },
] }] }, "latest"]);
if (sim.error) console.log(sim.error); else for (const c of sim.result[0].calls) console.log(`   status ${c.status} gasUsed ${BigInt(c.gasUsed)} logs ${c.logs.length} return ${c.returnData.slice(0, 66)}`);
