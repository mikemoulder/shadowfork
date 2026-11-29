import { useState } from "react";
import { api, useApi } from "../api";
import { ErrorBox, Panel } from "../ui";

interface Result {
  name: string;
  ok: boolean;
  static: { ok: boolean; bytes: number; issues: { opcode: string; eip: string; pcs: number[] }[]; hint?: string };
  liveDeploy: { ok: boolean; runtimeBytes: number; gasEstimate: number | null; error?: string } | null;
  liveSkipped?: string;
}

const SAMPLES = [
  { file: "/samples/CancunVault.cancun.json", label: "OZ ReentrancyGuardTransient, solc default (Cancun)" },
  { file: "/samples/TreasuryGuard.shanghai.json", label: "TreasuryGuard, evmVersion shanghai" },
];

export function Preflight() {
  const probe = useApi<{ opcodes: { opcode: string; supported: boolean; detail?: string }[] }>("/api/probe");
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [drag, setDrag] = useState(false);

  async function run(name: string, artifact: unknown) {
    setBusy(true);
    setError(undefined);
    try {
      const r = await api<Result>("/api/preflight", { method: "POST", body: JSON.stringify({ artifact, name }) });
      setResults((x) => [r, ...x]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function files(list: FileList | null) {
    for (const f of Array.from(list ?? [])) {
      try {
        await run(f.name.replace(/\.json$/, ""), JSON.parse(await f.text()));
      } catch {
        setError(`${f.name} is not a JSON artifact`);
      }
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Deploy preflight</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">
          QIE mainnet is a Shanghai-level EVM: <span className="mono">TSTORE</span>, <span className="mono">TLOAD</span>, <span className="mono">MCOPY</span> and blob opcodes are rejected. Current solc targets Cancun by default, so a contract can compile, pass every test, and still revert on QIE. Drop a Hardhat or Foundry artifact here: Shadowfork checks the bytecode and dry-runs the deployment against live mainnet state with <span className="mono">eth_call</span>. Nothing is signed or sent.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <label
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); void files(e.dataTransfer.files); }}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed p-10 text-center transition-colors ${drag ? "border-signal bg-signal/5" : "border-line bg-panel hover:border-faint"}`}
          >
            <input type="file" accept=".json,application/json" multiple className="hidden" onChange={(e) => void files(e.target.files)} />
            <span className="text-sm font-medium">{busy ? "Checking against QIE mainnet…" : "Drop artifact JSON, or click to choose"}</span>
            <span className="mt-1 text-xs text-faint">artifacts/contracts/X.sol/X.json (Hardhat) or out/X.sol/X.json (Foundry)</span>
          </label>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-faint">Or try a sample:</span>
            {SAMPLES.map((s) => (
              <button key={s.file} disabled={busy} onClick={async () => run(s.file.split("/").pop()!.replace(".json", ""), await (await fetch(s.file)).json())} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-signal/40 hover:text-text">
                {s.label}
              </button>
            ))}
          </div>
          {error && <ErrorBox error={error} />}
          {results.map((r, i) => (
            <Panel key={i} className="enter" title={<span className="flex items-center gap-2"><span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${r.ok ? "bg-ok/15 text-ok" : "bg-crit/15 text-crit"}`}>{r.ok ? "PASS" : "FAIL"}</span><span className="text-text">{r.name}</span></span>} right={`${r.static.bytes.toLocaleString("en-US")} bytes`}>
              <div className="space-y-3 text-sm">
                <div>
                  <p className="text-xs uppercase tracking-wider text-faint">Static opcode check (target: shanghai)</p>
                  {r.static.issues.length === 0 ? <p className="mt-1 text-ok">No Cancun-only opcodes.</p> : (
                    <ul className="mt-1 space-y-1">
                      {r.static.issues.map((x) => (
                        <li key={x.opcode} className="mono text-crit">{x.opcode} <span className="text-muted">({x.eip}) at pc {x.pcs.slice(0, 4).join(", ")}{x.pcs.length > 4 ? "…" : ""}</span></li>
                      ))}
                    </ul>
                  )}
                  {r.static.hint && <p className="mt-1.5 text-med">Fix: {r.static.hint}</p>}
                </div>
                <div>
                  <p className="text-xs uppercase tracking-wider text-faint">Live deploy dry-run on QIE mainnet</p>
                  {r.liveDeploy ? (
                    r.liveDeploy.ok ? <p className="mt-1 text-ok">Constructor ran: {r.liveDeploy.runtimeBytes.toLocaleString("en-US")} bytes of runtime code, ~{r.liveDeploy.gasEstimate?.toLocaleString("en-US")} gas.</p> : <p className="mono mt-1 break-all text-crit">{r.liveDeploy.error}</p>
                  ) : <p className="mt-1 text-muted">{r.liveSkipped}</p>}
                </div>
              </div>
            </Panel>
          ))}
        </div>

        <Panel title="What this node executes" right="probed live">
          {probe.error ? <ErrorBox error={probe.error} retry={probe.reload} /> : (
            <ul className="space-y-2 text-sm">
              {(probe.data?.opcodes ?? []).map((o) => (
                <li key={o.opcode} className="flex items-center justify-between">
                  <span className="mono">{o.opcode}</span>
                  <span className={o.supported ? "text-ok" : "text-crit"}>{o.supported ? "supported" : "rejected"}</span>
                </li>
              ))}
              {!probe.data && <li className="text-muted">Probing…</li>}
            </ul>
          )}
          <p className="mt-4 text-xs leading-relaxed text-faint">Each opcode is run inside an <span className="mono">eth_call</span> with no target, so the answer comes from the chain itself rather than from documentation.</p>
          <pre className="mono mt-4 overflow-x-auto rounded-lg bg-ink p-3 text-[11px] text-muted">{`# hardhat.config
solidity: { version: "0.8.24",
  settings: { evmVersion: "shanghai" } }

# foundry.toml
evm_version = "shanghai"

# CI
npx shadowfork preflight artifacts/**/*.json`}</pre>
        </Panel>
      </div>
    </div>
  );
}
