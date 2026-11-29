// End-to-end check against a local Hardhat node after deploy.cjs + demo-guard.cjs:
// the monitor must index the guard's on-chain events and raise policy alerts for them.
process.env.QIE_NETWORK = "local";
process.env.SHADOWFORK_DB = ":memory:";
process.env.SHADOWFORK_BACKFILL_BLOCKS = "1000";
const { readFileSync } = await import("node:fs");
const { QieRpc } = await import("../src/core/rpc.ts");
const { Store } = await import("../src/server/store.ts");
const { Monitor } = await import("../src/server/monitor.ts");
const d = JSON.parse(readFileSync("contracts/deployments/localhost.local.json", "utf8"));
const rpc = new QieRpc(undefined, "live");
const s = new Monitor(rpc, new Store(":memory:"));
const src = readFileSync("policies/examples/treasury-guard.yml", "utf8").replace("contracts: []", `contracts:\n  - "${d.contracts.GuardedVault}"\n  - "${d.contracts.TreasuryGuard}"`);
s.upsertPolicy(src);
s.status.head = await rpc.blockNumber();
await s.tick();
const alerts = s.store.alerts();
console.log("events indexed:", s.status.eventsIndexed, "error:", s.status.lastError);
for (const a of alerts.reverse()) console.log(a.severity.padEnd(8), a.ruleId.padEnd(18), a.title, "|", a.actions.map((x) => `${x.action}:${x.status}`).join(" "));
// ── Response action: Shadowfork's guardian key pauses the vault through TreasuryGuard ──
const { createWalletClient, createPublicClient, http, parseEther, parseAbi } = await import("viem");
const { privateKeyToAccount } = await import("viem/accounts");
const { hardhat } = await import("viem/chains");
const { runActions } = await import("../src/server/actions.ts");
const envFile = readFileSync(".env", "utf8");
const gkey = envFile.match(/^SHADOWFORK_GUARDIAN_KEY=(0x[0-9a-f]{64})$/m)?.[1] as `0x${string}`;
const pub = createPublicClient({ chain: hardhat, transport: http() });
// fund the guardian with gas from Hardhat's well-known test account #0
const funder = createWalletClient({ chain: hardhat, transport: http(), account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80") });
await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: privateKeyToAccount(gkey).address, value: parseEther("1") }) });
process.env.SHADOWFORK_GUARDIAN_KEY = gkey;
process.env.SHADOWFORK_GUARD_ADDRESS = d.contracts.TreasuryGuard;
process.env.SHADOWFORK_GUARDED_ACCOUNT = d.contracts.GuardedVault;
const fake = { ...alerts[0], id: "A-e2e0000000000001" };
const dry = await runActions(fake, ["pause_guard"], { dryRun: true, chain: rpc.config });
const live = await runActions(fake, ["pause_guard"], { dryRun: false, chain: rpc.config });
console.log("pause_guard dry-run:", dry[0].status, "|", dry[0].detail);
console.log("pause_guard live:   ", live[0].status, "|", live[0].detail);
if (live[0].status === "done") await pub.waitForTransactionReceipt({ hash: live[0].detail as `0x${string}` });
const guardAbi = parseAbi(["function paused(address) view returns (bool)", "function setLimits(address,address,uint128,uint128,bool,bytes32)", "function unpause(address)"]);
const isPaused = await pub.readContract({ address: d.contracts.TreasuryGuard, abi: guardAbi, functionName: "paused", args: [d.contracts.GuardedVault] });
console.log("vault paused on-chain after action:", isPaused);
// the guardian must NOT be able to do anything else
const g = createWalletClient({ chain: hardhat, transport: http(), account: privateKeyToAccount(gkey) });
let escalation = "blocked";
try { await g.writeContract({ address: d.contracts.TreasuryGuard, abi: guardAbi, functionName: "unpause", args: [d.contracts.GuardedVault] }); escalation = "ALLOWED"; } catch {}
console.log("guardian tries unpause():", escalation);
await funder.writeContract({ address: d.contracts.TreasuryGuard, abi: guardAbi, functionName: "unpause", args: [d.contracts.GuardedVault] });

const want = ["guard-blocked", "treasury-paused"];
const got = new Set(alerts.map((a) => a.ruleId));
const ok = want.every((w) => got.has(w)) && alerts.filter((a) => a.ruleId === "guard-blocked").length === 2 && dry[0].status === "dry-run" && live[0].status === "done" && isPaused === true && escalation === "blocked";
console.log(ok ? "E2E PASS" : "E2E FAIL");
process.exit(ok ? 0 : 1);
