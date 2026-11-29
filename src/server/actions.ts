// Response actions. The engine proposes; this file decides, with hard limits:
//  - webhook:     HMAC-SHA256 signed body with timestamp (receiver rejects replays > 5 min).
//  - pause_guard: the ONLY on-chain write Shadowfork can make. It calls TreasuryGuard.pause()
//                 with a guardian key that can pause and nothing else; it cannot move funds,
//                 change limits or unpause (those are owner-only in the contract).
//                 Off unless SHADOWFORK_GUARDIAN_KEY and SHADOWFORK_GUARD_ADDRESS are set, and
//                 always dry-run while the policy has dry_run: true.

import { createHmac } from "node:crypto";
import { createWalletClient, defineChain, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainConfig } from "../core/chain.ts";
import type { Alert } from "../core/types.ts";

const GUARD_ABI = parseAbi(["function pause(address account, bytes32 alertId)"]);

export function signWebhook(secret: string, ts: number, body: string) {
  return createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
}

export async function runActions(alert: Alert, actions: string[], opts: { dryRun: boolean; chain: ChainConfig }): Promise<Alert["actions"]> {
  const results: Alert["actions"] = [];
  for (const action of actions) {
    if (action === "alert") {
      results.push({ action, status: "done" });
    } else if (action === "webhook") {
      const url = process.env.SHADOWFORK_WEBHOOK_URL;
      if (!url) {
        results.push({ action, status: "skipped", detail: "SHADOWFORK_WEBHOOK_URL not set" });
        continue;
      }
      const ts = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({ type: "shadowfork.alert", alert });
      const sig = signWebhook(process.env.SHADOWFORK_WEBHOOK_SECRET ?? "", ts, body);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-shadowfork-timestamp": String(ts), "x-shadowfork-signature": `sha256=${sig}` },
          body,
          signal: AbortSignal.timeout(5000),
        });
        results.push({ action, status: res.ok ? "done" : "failed", detail: `HTTP ${res.status}` });
      } catch (e) {
        results.push({ action, status: "failed", detail: (e as Error).message });
      }
    } else if (action === "pause_guard") {
      results.push(await pauseGuard(alert, opts));
    }
  }
  return results;
}

async function pauseGuard(alert: Alert, opts: { dryRun: boolean; chain: ChainConfig }): Promise<Alert["actions"][number]> {
  const guard = process.env.SHADOWFORK_GUARD_ADDRESS as Hex | undefined;
  const account = (process.env.SHADOWFORK_GUARDED_ACCOUNT as Hex | undefined) ?? (alert.contract as Hex);
  const alertId = ("0x" + alert.id.replace(/^A-/, "").padEnd(64, "0").slice(0, 64)) as Hex;
  const what = `TreasuryGuard(${guard ?? "unset"}).pause(${account}, ${alertId.slice(0, 18)}...)`;
  if (opts.dryRun) return { action: "pause_guard", status: "dry-run", detail: `would call ${what}` };
  const key = process.env.SHADOWFORK_GUARDIAN_KEY as Hex | undefined;
  if (!guard || !key) return { action: "pause_guard", status: "skipped", detail: "guardian key or guard address not configured" };
  try {
    const chain = defineChain({
      id: opts.chain.chainId,
      name: `QIE ${opts.chain.network}`,
      nativeCurrency: { name: opts.chain.nativeSymbol, symbol: opts.chain.nativeSymbol, decimals: 18 },
      rpcUrls: { default: { http: opts.chain.rpcUrls } },
    });
    const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(opts.chain.rpcUrls[0]) });
    const hash = await wallet.writeContract({ address: guard, abi: GUARD_ABI, functionName: "pause", args: [account, alertId] });
    return { action: "pause_guard", status: "done", detail: hash };
  } catch (e) {
    return { action: "pause_guard", status: "failed", detail: (e as Error).message.split("\n")[0] };
  }
}
