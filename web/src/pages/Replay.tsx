import { useApi, type Frame } from "../api";
import { ErrorBox, Panel, SearchBar, Skeleton, Stat, TxLink } from "../ui";
import { FrameView } from "./TxInspector";
import { FailurePanel, OracleReads, type Failure, type OracleRead } from "./Simulate";

interface ReplayResult {
  status: string;
  block: number;
  gasUsed: number;
  qieGasCharged: number;
  gasLimit: number;
  tree: Frame | null;
  nodeAgreement: string[] | null;
  fork: { execMs: number; accountFetches: number; storageFetches: number };
  assetChanges: { account: string; symbol?: string; formatted?: string; delta: string }[];
  gas: { wastedGas: number; recommendedLimit: number; note: string };
  oracleReads?: OracleRead[];
  failure?: Failure;
}

const HASH = /^0x[0-9a-fA-F]{64}$/;

export function Replay({ hash }: { hash?: string }) {
  const r = useApi<ReplayResult>(hash && HASH.test(hash) ? `/api/replay/${hash}` : null, [hash]);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Replay a mined transaction</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted">Re-executes the transaction in Shadowfork's EVM from its exact pre-state, then diffs every call frame, output and gas figure against the QIE node's own trace. This is the check that keeps the engine honest.</p>
      </div>
      <SearchBar placeholder="0x… transaction hash" initial={hash ?? ""} pattern={HASH} button="Replay" onSubmit={(h) => (location.hash = `#/replay/${h}`)} />
      {!hash && <p className="text-sm text-muted">Try <a className="mono text-signal" href="#/replay/0xee6ee0b21282d54ded2103a8878d5b6f49bb2ca27a51018b9973471154196ce0">a QIEDEX swap</a> <a className="mono text-signal" href="#/replay/0xf4e11f3f34c4e8dafa89cee34ab3744e81532845807af9667e55e725e0a20a4c">a factory that deploys two contracts</a>, or <a className="mono text-signal" href="#/replay/0x1eeb84f73b7f4a0c4cc8bcb2def8139cd51b440c710ec056e106861513e57e2f">a money-market borrow</a>.</p>}
      {r.loading && <Skeleton lines={6} />}
      {r.error && <ErrorBox error={r.error} retry={r.reload} />}
      {r.data && (
        <div className="enter space-y-6">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
            <div className="bg-panel p-4"><Stat label="Agreement with the node" value={r.data.nodeAgreement === null ? "n/a" : r.data.nodeAgreement.length === 0 ? <span className="text-ok">exact</span> : <span className="text-crit">{r.data.nodeAgreement.length} differences</span>} sub="type, from, to, input, output, error, value, gas per frame" /></div>
            <div className="bg-panel p-4"><Stat label="Gas used / billed" value={`${r.data.gasUsed.toLocaleString("en-US")} / ${r.data.qieGasCharged.toLocaleString("en-US")}`} sub={`limit ${r.data.gasLimit.toLocaleString("en-US")}`} /></div>
            <div className="bg-panel p-4"><Stat label="Overpaid" value={<span className={r.data.gas.wastedGas ? "text-med" : ""}>{r.data.gas.wastedGas.toLocaleString("en-US")} gas</span>} sub={r.data.gas.wastedGas ? `limit ${r.data.gas.recommendedLimit.toLocaleString("en-US")} would have avoided it` : "within QIE's 2x window"} /></div>
            <div className="bg-panel p-4"><Stat label="Local execution" value={`${r.data.fork.execMs} ms`} sub={`block ${r.data.block.toLocaleString("en-US")}`} /></div>
          </div>
          {!!r.data.nodeAgreement?.length && <ErrorBox error={r.data.nodeAgreement.join("\n")} />}
          {r.data.status !== "success" && <FailurePanel f={r.data.failure} />}
          <OracleReads reads={r.data.oracleReads} />
          <Panel title="Call tree" right={<TxLink h={hash!} internal={false} />}>{r.data.tree ? <FrameView f={r.data.tree} /> : null}</Panel>
        </div>
      )}
    </div>
  );
}
