import { useEffect, useState } from "react";
import { api, ApiError, short, useApi } from "../api";
import { ErrorBox, Panel, Sev, Skeleton } from "../ui";
import type { Severity } from "../api";

interface PolicyRow {
  name: string;
  policyId: string;
  version: number;
  contentHash: string;
  dryRun: boolean;
  rules: { id: string; on: string; severity: Severity; actions: string[]; [k: string]: unknown }[];
  contracts: string[];
  source: string;
  history: { version: number; content_hash: string; created_at: number; anchor_tx: string | null }[];
  anchor: { registry: string; onchainVersion?: number; onchainHash?: string; publishedBlock?: number; matches?: boolean; error?: string } | null;
}

export function Policies() {
  const p = useApi<{ policies: PolicyRow[]; registry: string | null }>("/api/policies");
  const [draft, setDraft] = useState("");
  const [check, setCheck] = useState<{ ok: true; policyId: string; contentHash: string } | { ok: false; issues: string[] } | null>(null);

  useEffect(() => {
    if (!draft && p.data?.policies[0]) setDraft(p.data.policies[0].source);
  }, [p.data, draft]);
  useEffect(() => {
    if (!draft) return;
    const t = setTimeout(async () => {
      try {
        const r = await api<{ policyId: string; contentHash: string }>("/api/policies/validate", { method: "POST", body: JSON.stringify({ source: draft }) });
        setCheck({ ok: true, ...r });
      } catch (e) {
        setCheck({ ok: false, issues: ((e as ApiError).body as { issues?: string[] })?.issues ?? [(e as Error).message] });
      }
    }, 300);
    return () => clearTimeout(t);
  }, [draft]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Policies as code</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          A policy is YAML, validated strictly and hashed canonically (keccak256 of sorted-key JSON). Publish that hash to the on-chain <span className="mono">PolicyRegistry</span> and every alert becomes checkable: its rule id, version and content hash must match what was published before the alert fired.
        </p>
      </div>
      {p.loading && <Skeleton lines={4} />}
      {p.error && <ErrorBox error={p.error} retry={p.reload} />}
      {p.data?.policies.map((x) => (
        <Panel key={x.policyId} title={<span className="text-text">{x.name}</span>} right={<span className="mono">v{x.version} · {short(x.contentHash, 6)} {x.dryRun ? "· dry-run" : "· LIVE responses"}</span>} pad={false}>
          <table className="w-full text-left text-[13px]">
            <thead className="text-[11px] uppercase tracking-wider text-faint">
              <tr><th className="px-4 py-2 font-normal">Rule</th><th className="px-2 py-2 font-normal">Trigger</th><th className="px-2 py-2 font-normal">Severity</th><th className="px-2 py-2 font-normal">Parameters</th><th className="px-4 py-2 font-normal">Actions</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {x.rules.map((r) => (
                <tr key={r.id}>
                  <td className="mono px-4 py-2">{r.id}</td>
                  <td className="mono px-2 py-2 text-muted">{r.on}</td>
                  <td className="px-2 py-2"><Sev s={r.severity} /></td>
                  <td className="mono px-2 py-2 text-xs text-muted">{params(r)}</td>
                  <td className="mono px-4 py-2 text-xs">{r.actions.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mono border-t border-line px-4 py-2.5 text-[11px] text-faint">
            policyId {x.policyId} · contentHash {x.contentHash} · {x.contracts.length} contracts in scope
          </div>
          <div className="border-t border-line px-4 py-2.5 text-xs">
            {!x.anchor ? (
              <span className="text-faint">Not anchored on-chain. Anchoring is optional: deploy your own PolicyRegistry with <span className="mono">npm run contracts:deploy:mainnet</span> to publish this hash.</span>
            ) : x.anchor.error ? (
              <span className="text-med">Registry read failed: {x.anchor.error}</span>
            ) : !x.anchor.onchainVersion ? (
              <span className="text-med">Registry <span className="mono">{short(x.anchor.registry)}</span> has no version of this policy yet.</span>
            ) : x.anchor.matches ? (
              <span className="text-ok">✓ Anchored on-chain: PolicyRegistry <span className="mono">{short(x.anchor.registry)}</span> v{x.anchor.onchainVersion} (block {x.anchor.publishedBlock?.toLocaleString("en-US")}) matches this content hash.</span>
            ) : (
              <span className="text-crit">✕ Drift: on-chain v{x.anchor.onchainVersion} hash <span className="mono">{short(x.anchor.onchainHash, 6)}</span> differs from the running policy. Re-publish or revert.</span>
            )}
          </div>
        </Panel>
      ))}

      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="Editor" right="validates and hashes as you type">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} className="mono scroll-thin h-[460px] w-full resize-y rounded-lg border border-line bg-ink p-3 text-[12px] leading-relaxed outline-none focus:border-signal/50" />
        </Panel>
        <Panel className="lg:col-span-2" title="Result">
          {!check ? <p className="text-sm text-muted">Edit the policy to see its hash.</p> : check.ok ? (
            <div className="space-y-3 text-sm">
              <p className="text-ok">Valid policy</p>
              <div><p className="text-[11px] uppercase tracking-wider text-faint">policyId</p><p className="mono break-all text-xs">{check.policyId}</p></div>
              <div><p className="text-[11px] uppercase tracking-wider text-faint">contentHash</p><p className="mono break-all text-xs">{check.contentHash}</p></div>
              <p className="text-xs text-faint">Change any threshold and the hash changes. Reorder keys or reformat and it does not.</p>
              <pre className="mono overflow-x-auto rounded-lg bg-ink p-3 text-[11px] text-muted">{`registry.publish(\n  ${short(check.policyId, 8)},\n  ${short(check.contentHash, 8)},\n  "policies/<name>.yml")`}</pre>
            </div>
          ) : (
            <div>
              <p className="text-sm text-crit">{check.issues.length} problem{check.issues.length > 1 ? "s" : ""}</p>
              <ul className="mono mt-2 space-y-1 text-xs text-muted">{check.issues.map((i, n) => <li key={n}>· {i}</li>)}</ul>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

function params(r: Record<string, unknown>) {
  const skip = new Set(["id", "on", "severity", "actions"]);
  return Object.entries(r).filter(([k]) => !skip.has(k)).map(([k, v]) => `${k}=${Array.isArray(v) ? (v as string[]).map((x) => (x.startsWith?.("0x") ? short(x) : x)).join("|") : typeof v === "string" && v.startsWith("0x") ? short(v) : v}`).join("  ") || "none";
}
