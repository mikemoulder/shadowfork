import { useEffect, useRef, useState } from "react";
import { api, rpc } from "../api";
import { ErrorBox, Panel, Stat, TxLink } from "../ui";

interface Case {
  hash: string;
  block: number;
  selector: string;
  verdict: string;
  gasBaseline?: number;
  gasCandidate?: number;
  details: string[];
}
interface Job {
  status: "running" | "done" | "failed";
  cases: Case[];
  error?: string;
  startedAt: number;
  report?: { counts: Record<string, number>; gas: { deltaPct: number }; baselineFidelity: { checked: number; matchedChain: number }; codeAt: string; target: string; sampled: number };
}

const V: Record<string, { label: string; cls: string }> = {
  identical: { label: "identical", cls: "text-ok" },
  "gas-only": { label: "gas only", cls: "text-low" },
  "exceeds-original-gas-limit": { label: "needs more gas", cls: "text-med" },
  "behaviour-changed": { label: "BEHAVIOUR CHANGED", cls: "text-crit font-semibold" },
  "now-reverts": { label: "NOW REVERTS", cls: "text-crit font-semibold" },
  "now-succeeds": { label: "NOW SUCCEEDS", cls: "text-crit font-semibold" },
  "baseline-mismatch": { label: "skipped", cls: "text-faint" },
  error: { label: "error", cls: "text-faint" },
};

const SAMPLES = [
  { file: "/samples/QUSDC.v1.json", label: "QUSDC v1 (recompiled deployed source)" },
  { file: "/samples/QUSDC.v2-safe.json", label: "QUSDC v2: additive functions" },
  { file: "/samples/QUSDC.v2-bug.json", label: "QUSDC v2: refactored transferFrom" },
  { file: "/samples/QUSDC.v2-reorder.json", label: "QUSDC v2: reordered inheritance" },
];

export function Regress() {
  const [address, setAddress] = useState("0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5");
  const [runtime, setRuntime] = useState("");
  const [artifact, setArtifact] = useState<Record<string, unknown> | null>(null);
  const [layout, setLayout] = useState<{ compatible: boolean; issues: { kind: string; severity: string; detail: string }[] } | null>(null);
  const [fuzz, setFuzz] = useState<{ invariants: Record<string, string>; violations: { invariant: string; sequence: number; step: number; op: string; detail: string }[]; stepsRun: number; seed: number; ms: number } | null>(null);
  const [checking, setChecking] = useState("");
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(25);
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string>();
  const timer = useRef<number | null>(null);

  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  async function load(file: string, label: string) {
    const a = await (await fetch(file)).json();
    setRuntime(a.deployedBytecode);
    setArtifact(a);
    setName(label);
    setLayout(null);
    setFuzz(null);
  }
  async function fromFile(f: File) {
    const a = JSON.parse(await f.text());
    setRuntime(typeof a.deployedBytecode === "string" ? a.deployedBytecode : a.deployedBytecode?.object);
    setArtifact(a);
    setName(f.name);
    setLayout(null);
    setFuzz(null);
  }
  async function checkLayout() {
    setChecking("layout"); setErr(undefined);
    try { setLayout(await rpc("shadowfork_layout", [address, artifact])); } catch (e) { setErr((e as Error).message); } finally { setChecking(""); }
  }
  async function runFuzz() {
    setChecking("fuzz"); setErr(undefined);
    try { setFuzz(await rpc("shadowfork_fuzz", [address, { candidateRuntime: runtime, sequences: 6, steps: 12, seed: 42 }])); } catch (e) { setErr((e as Error).message); } finally { setChecking(""); }
  }
  async function start() {
    setErr(undefined);
    setJob(null);
    try {
      const { id } = await api<{ id: string }>("/api/regress", { method: "POST", body: JSON.stringify({ address, runtime, limit }) });
      const poll = async () => {
        const j = await api<Job>(`/api/regress/${id}`);
        setJob(j);
        if (j.status !== "running" && timer.current) clearInterval(timer.current);
      };
      timer.current = window.setInterval(poll, 1200);
      void poll();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const broken = job ? job.cases.filter((c) => ["behaviour-changed", "now-reverts", "now-succeeds"].includes(c.verdict)).length : 0;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Upgrade regression against real history</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          Every recent transaction that touched the contract is executed twice from the identical pre-state: once with the deployed code, once with yours. Differences in status, return data, events or storage writes are behaviour your upgrade would change. Each baseline run is checked against what actually happened on chain. For EIP-1967 proxies the candidate replaces the implementation.
        </p>
      </div>
      <Panel>
        <div className="grid gap-3 md:grid-cols-[1fr_140px]">
          <label className="text-xs text-faint">contract address on QIE mainnet
            <input value={address} onChange={(e) => setAddress(e.target.value)} spellCheck={false} className="mono mt-1 h-10 w-full rounded-lg border border-line bg-ink px-3 text-[13px] text-text outline-none focus:border-signal/60" />
          </label>
          <label className="text-xs text-faint">transactions
            <input type="number" min={5} max={100} value={limit} onChange={(e) => setLimit(Number(e.target.value))} className="mono mt-1 h-10 w-full rounded-lg border border-line bg-ink px-3 text-[13px] text-text outline-none focus:border-signal/60" />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-faint">Candidate:</span>
          {SAMPLES.map((s) => (
            <button key={s.file} onClick={() => load(s.file, s.label)} className={`rounded-md border px-2.5 py-1 ${name === s.label ? "border-signal/60 text-text" : "border-line text-muted hover:text-text"}`}>{s.label}</button>
          ))}
          <label className="cursor-pointer rounded-md border border-dashed border-line px-2.5 py-1 text-muted hover:text-text">
            your artifact.json
            <input type="file" accept=".json" className="hidden" onChange={(e) => e.target.files?.[0] && fromFile(e.target.files[0])} />
          </label>
        </div>
        <p className="mono mt-2 text-xs text-faint">{runtime ? `${name}: ${((runtime.length - 2) / 2).toLocaleString("en-US")} bytes of runtime code` : "no candidate selected"}</p>
        <button onClick={start} disabled={!runtime || job?.status === "running"} className="mt-4 h-11 rounded-lg bg-signal px-6 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50">
          {job?.status === "running" ? `Replaying… ${job.cases.length}/${limit}` : "Run regression"}
        </button>
        <button onClick={checkLayout} disabled={!artifact || !!checking} className="ml-2 mt-4 h-11 rounded-lg border border-line px-5 text-sm font-medium hover:border-signal/50 disabled:opacity-50">{checking === "layout" ? "Recompiling the deployed source…" : "Check storage layout"}</button>
        <button onClick={runFuzz} disabled={!runtime || !!checking} className="ml-2 mt-4 h-11 rounded-lg border border-line px-5 text-sm font-medium hover:border-signal/50 disabled:opacity-50">{checking === "fuzz" ? "Fuzzing on a fork…" : "Fuzz ERC-20 invariants"}</button>
      </Panel>
      {err && <ErrorBox error={err} />}
      {layout && (
        <Panel className="enter" title="Storage layout" right="deployed verified source, recompiled, against this build">
          <p className={layout.compatible ? "text-ok" : "font-medium text-crit"}>{layout.compatible ? "Compatible: every existing variable keeps its slot." : "Incompatible: the upgrade would read existing data from the wrong slots."}</p>
          <ul className="mt-3 space-y-1 text-[13px]">{layout.issues.map((i, n) => <li key={n}><span className={`mr-2 text-[11px] uppercase ${i.severity === "critical" ? "text-crit" : "text-muted"}`}>{i.kind}</span>{i.detail}</li>)}</ul>
        </Panel>
      )}
      {fuzz && (
        <Panel className="enter" title="ERC-20 invariants on a fork" right={`${fuzz.stepsRun} steps · seed ${fuzz.seed} · ${(fuzz.ms / 1000).toFixed(1)} s`}>
          <div className="flex flex-wrap gap-2">{Object.entries(fuzz.invariants).map(([k, v]) => <span key={k} className={`rounded px-2 py-1 text-xs font-medium ${v === "held" ? "bg-ok/15 text-ok" : "bg-crit/15 text-crit"}`}>{k} {v}</span>)}</div>
          <ul className="mt-3 space-y-1 text-[13px]">{fuzz.violations.slice(0, 5).map((v, n) => <li key={n}><span className="mono text-crit">{v.invariant}</span> sequence {v.sequence}{v.step >= 0 ? `, step ${v.step}` : ""}: <span className="mono">{v.op}</span>: {v.detail}</li>)}</ul>
        </Panel>
      )}
      {job?.error && <ErrorBox error={job.error} />}
      {job && (
        <div className="enter space-y-6">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
            <div className="bg-panel p-4"><Stat label="Verdict" value={job.status === "running" ? "…" : broken ? <span className="text-crit">changes behaviour</span> : <span className="text-ok">no behaviour change</span>} sub={`${job.cases.length} transactions replayed`} /></div>
            <div className="bg-panel p-4"><Stat label="Behaviour changes" value={<span className={broken ? "text-crit" : ""}>{broken}</span>} sub="reverts, events, storage, return data" /></div>
            <div className="bg-panel p-4"><Stat label="Gas" value={job.report ? `${job.report.gas.deltaPct >= 0 ? "+" : ""}${job.report.gas.deltaPct.toFixed(2)}%` : "…"} sub={`${job.cases.filter((c) => c.verdict === "exceeds-original-gas-limit").length} exceed their original limit`} /></div>
            <div className="bg-panel p-4"><Stat label="Baseline fidelity" value={job.report ? `${job.report.baselineFidelity.matchedChain}/${job.report.baselineFidelity.checked}` : "…"} sub="baseline replays that match the chain" /></div>
          </div>
          <Panel title="Transactions" pad={false}>
            <ul className="divide-y divide-line text-[13px]">
              {job.cases.map((c) => (
                <li key={c.hash} className="enter grid grid-cols-[150px_1fr] gap-3 px-4 py-2.5 md:grid-cols-[150px_220px_90px_1fr]">
                  <span className={`text-xs uppercase tracking-wide ${V[c.verdict]?.cls}`}>{V[c.verdict]?.label ?? c.verdict}</span>
                  <TxLink h={c.hash} internal={false} />
                  <span className="mono hidden text-xs text-faint md:block">{c.selector}</span>
                  <span className="truncate text-xs text-muted" title={c.details.join("\n")}>{c.details[0] ?? (c.gasCandidate !== undefined && c.gasBaseline !== c.gasCandidate ? `gas ${c.gasBaseline} → ${c.gasCandidate}` : "")}</span>
                </li>
              ))}
            </ul>
          </Panel>
          <pre className="mono overflow-x-auto rounded-xl border border-line bg-panel p-4 text-[12px] text-muted">{`# the same check in CI: exit code 1 on any behaviour change
npx shadowfork regress ${address} artifacts/contracts/Token.sol/Token.json --limit ${limit} --fail`}</pre>
        </div>
      )}
    </div>
  );
}
