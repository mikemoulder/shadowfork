import { ago, useApi, type Alert } from "../api";
import { Addr, ErrorBox, EvidenceItem, Panel, Sev, Skeleton } from "../ui";

export function AlertPage({ id }: { id: string }) {
  const a = useApi<Alert>(`/api/alerts/${id}`, [id]);
  if (a.loading) return <Skeleton lines={6} />;
  if (a.error || !a.data) return <ErrorBox error={a.error ?? "not found"} retry={a.reload} />;
  const x = a.data;

  const report = [
    `# Incident: ${x.title}`,
    ``,
    `- Severity: ${x.severity}`,
    `- Raised: ${new Date(x.createdAt).toISOString()}`,
    `- Contract: ${x.contract}`,
    `- Block: ${x.block}${x.txHash ? `\n- Transaction: ${x.txHash}` : ""}`,
    `- Rule: ${x.ruleId} (policy ${x.policyId}, v${x.policyVersion}, content hash ${x.policyHash})`,
    ``,
    `## Detail`,
    x.detail,
    ``,
    `## Evidence`,
    ...x.evidence.map((e) => `- ${JSON.stringify(e)}`),
    ``,
    `## Response`,
    ...x.actions.map((r) => `- ${r.action}: ${r.status}${r.detail ? ` (${r.detail})` : ""}`),
  ].join("\n");

  return (
    <div className="enter space-y-6">
      <a href="#/monitor" className="text-sm text-muted hover:text-text">← Monitor</a>
      <div className="flex flex-wrap items-start gap-3">
        <Sev s={x.severity} />
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{x.title}</h1>
          <p className="mt-1 text-sm text-muted">{x.detail}</p>
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <Panel className="lg:col-span-2" title="Evidence" right="every item is checkable on-chain">
          <div className="space-y-2 text-sm">{x.evidence.map((e, i) => <EvidenceItem key={i} e={e} />)}</div>
          {x.txHash && <a href={`#/tx/${x.txHash}`} className="mt-4 inline-block rounded-lg bg-signal px-4 py-2 text-sm font-medium text-white hover:brightness-110">Inspect the transaction →</a>}
        </Panel>
        <Panel title="Context">
          <dl className="space-y-3 text-sm">
            <div><dt className="text-[11px] uppercase tracking-wider text-faint">Contract</dt><dd><Addr a={x.contract} /></dd></div>
            <div><dt className="text-[11px] uppercase tracking-wider text-faint">Block</dt><dd className="mono">{x.block.toLocaleString("en-US")}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wider text-faint">Raised</dt><dd>{ago(x.createdAt)}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wider text-faint">Rule</dt><dd className="mono text-xs">{x.ruleId} · v{x.policyVersion}</dd></div>
            <div><dt className="text-[11px] uppercase tracking-wider text-faint">Policy hash</dt><dd className="mono break-all text-xs text-muted">{x.policyHash}</dd></div>
            <div>
              <dt className="text-[11px] uppercase tracking-wider text-faint">Response</dt>
              <dd className="mt-1 space-y-1">
                {x.actions.map((r) => (
                  <div key={r.action} className="mono text-xs"><span className={r.status === "done" ? "text-ok" : r.status === "failed" ? "text-crit" : "text-med"}>{r.status}</span> {r.action}{r.detail && <span className="block break-all text-faint">{r.detail}</span>}</div>
                ))}
              </dd>
            </div>
          </dl>
        </Panel>
      </div>
      <Panel title="Incident report" right={<button onClick={() => { const b = new Blob([report], { type: "text/markdown" }); const u = URL.createObjectURL(b); const l = document.createElement("a"); l.href = u; l.download = `incident-${x.id}.md`; l.click(); URL.revokeObjectURL(u); }} className="text-signal hover:underline">Download .md</button>}>
        <pre className="mono scroll-thin max-h-80 overflow-auto whitespace-pre-wrap text-[12px] text-muted">{report}</pre>
      </Panel>
    </div>
  );
}
