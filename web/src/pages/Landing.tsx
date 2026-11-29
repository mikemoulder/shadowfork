import { useApi } from "../api";
import { Panel } from "../ui";

interface Verification {
  engine: { matched: number; total: number; framesCompared: number; ranAt: string; headBlock: number } | null;
  gasAudit: { txs: number; floorHits: number; wastedPct: number; blocks: [number, number] } | null;
}

const ROWS: [string, string, string][] = [
  ["debug_traceCall", "-32601 not available", "full call tree of an unsigned tx"],
  ["eth_simulateV1", "not available", "multi-call blocks with state overrides"],
  ["eth_call + state overrides", "not available", "executed on a local fork"],
  ["callTracer withLog", "silently ignored", "logs per frame, reverted logs dropped"],
  ["prestateTracer diffMode", "silently ignored", "true pre/post diff"],
  ["prestate of the sender", "off by the upfront fee and one nonce", "corrected"],
  ["tracerConfig as an object", "-32602 rejected", "accepted"],
  ["upgrade regression", "n/a", "replay real history against new code"],
];

export function Landing() {
  const v = useApi<Verification>("/api/verification");
  const endpoint = `${location.origin}/rpc`;
  const e = v.data?.engine;
  const g = v.data?.gasAudit;
  return (
    <div className="space-y-10">
      <section className="pt-4">
        <p className="mono text-xs uppercase tracking-[0.2em] text-signal">Execution engine for QIE</p>
        <h1 className="mt-3 max-w-4xl text-4xl font-semibold leading-tight tracking-tight md:text-5xl">
          Simulate, trace and regression-test any transaction on QIE mainnet before it is real.
        </h1>
        <p className="mt-4 max-w-3xl text-[15px] leading-relaxed text-muted">
          QIE's public nodes cannot trace an unsigned transaction. Shadowfork runs its own EVM against QIE's archive state, matched to QIE's actual rules, and exposes it as a drop-in JSON-RPC endpoint. Point Foundry, Hardhat, viem or ethers at it and nothing else changes.
        </p>
        <div className="mt-6 grid gap-3 lg:grid-cols-2">
          <pre className="mono overflow-x-auto rounded-xl border border-line bg-panel p-4 text-[12.5px] leading-relaxed text-muted">{`# the QIE node
$ cast call --trace --rpc-url https://rpc1mainnet.qie.digital ...
`}<span className="text-crit">{`Error: the method debug_traceCall does not exist/is not available`}</span>{`

# same command through Shadowfork
$ cast call --trace --rpc-url ${endpoint} ...
`}<span className="text-ok">{`Traces:
  [103149] Router::swapExactETHForTokens(...)
    ├─ [2517] Pair::getReserves() [staticcall]
    ├─ [23846] WQIE::deposit{value: 100e18}()`}</span></pre>
          <pre className="mono overflow-x-auto rounded-xl border border-line bg-panel p-4 text-[12.5px] leading-relaxed text-muted">{`import { createPublicClient, http } from "viem"

const qie = createPublicClient({
  transport: http("${endpoint}"),
})

const trace = await qie.request({
  method: "debug_traceCall",
  params: [tx, "latest", {
    tracer: "callTracer",
    tracerConfig: { withLog: true },
    stateOverrides: { [me]: { balance: "0x56bc75e2d63100000" } },
  }],
})`}</pre>
        </div>
      </section>

      <section className="grid gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        {[
          [e ? `${e.matched}/${e.total}` : "…", "mainnet txs re-executed identically", e ? `${e.framesCompared} call frames diffed against the node` : ""],
          ["Paris + PUSH0", "QIE's real EVM rules", "not Shanghai: no EIP-3860, no EIP-3651, no transient storage"],
          [g ? `${g.wastedPct}%` : "…", "of billed gas paid for nothing", g ? `${g.floorHits}/${g.txs} recent txs billed the half-limit floor` : "gas audit running"],
          ["0 keys", "to use it", "public archive RPC underneath, failover across rpc1-rpc5"],
        ].map(([a, b, c], i) => (
          <div key={i} className="bg-panel p-5">
            <div className="text-2xl font-semibold tracking-tight">{a}</div>
            <div className="mt-1 text-sm">{b}</div>
            <div className="mt-1 text-xs text-faint">{c}</div>
          </div>
        ))}
      </section>

      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="What the QIE node does vs. this endpoint" pad={false}>
          <table className="w-full text-left text-[13px]">
            <thead className="text-[11px] uppercase tracking-wider text-faint">
              <tr><th className="px-4 py-2 font-normal">Capability</th><th className="px-2 py-2 font-normal">QIE public RPC</th><th className="px-4 py-2 font-normal">Shadowfork</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {ROWS.map(([a, b, c]) => (
                <tr key={a}><td className="mono px-4 py-2">{a}</td><td className="px-2 py-2 text-crit">{b}</td><td className="px-4 py-2 text-ok">{c}</td></tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel className="lg:col-span-2" title="Try it">
          <div className="space-y-3 text-sm">
            <a href="#/simulate" className="block rounded-lg border border-line p-3 hover:border-signal/50"><span className="font-medium">Simulate</span><span className="block text-xs text-muted">Trace an unsigned transaction on today's mainnet state: call tree, asset changes, what QIE will bill.</span></a>
            <a href="#/regress" className="block rounded-lg border border-line p-3 hover:border-signal/50"><span className="font-medium">Upgrade regression</span><span className="block text-xs text-muted">Replay a contract's real history against new bytecode and see what breaks.</span></a>
            <a href="#/replay" className="block rounded-lg border border-line p-3 hover:border-signal/50"><span className="font-medium">Replay</span><span className="block text-xs text-muted">Re-execute any mined transaction locally and diff it against the node.</span></a>
            <a href="#/monitor" className="block rounded-lg border border-line p-3 hover:border-signal/50"><span className="font-medium">Monitor and analysis</span><span className="block text-xs text-muted">Policies, oracle health, contract scans, deploy preflight.</span></a>
          </div>
        </Panel>
      </div>
    </div>
  );
}
