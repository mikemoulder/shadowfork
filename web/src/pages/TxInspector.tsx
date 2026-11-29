import { useState } from "react";
import { short, txUrl, units, useApi, type Frame, type TxExplanation } from "../api";
import { Addr, ErrorBox, EvidenceItem, Findings, Panel, SearchBar, Skeleton, Stat } from "../ui";

const HASH = /^0x[0-9a-fA-F]{64}$/;

export function TxInspector({ hash }: { hash?: string }) {
  const tx = useApi<TxExplanation>(hash && HASH.test(hash) ? `/api/tx/${hash}` : null, [hash]);
  const recent = useApi<{ txs: { hash: string; event: string | null; address: string; block: number }[] }>(hash ? null : "/api/recent-txs");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Transaction inspector</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Paste any QIE mainnet transaction. Shadowfork replays it with <span className="mono">debug_traceTransaction</span>, decodes every internal call, reconstructs the state it changed and flags anything security-relevant.
        </p>
      </div>
      <SearchBar placeholder="0x… transaction hash" initial={hash ?? ""} pattern={HASH} onSubmit={(h) => (location.hash = `#/tx/${h}`)} />

      {!hash && (
        <Panel title="Recent transactions on watched contracts">
          {recent.loading ? (
            <Skeleton lines={4} />
          ) : !recent.data?.txs.length ? (
            <p className="text-sm text-muted">The indexer has not seen any transactions yet.</p>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {recent.data.txs.map((t) => (
                <li key={t.hash}>
                  <a href={`#/tx/${t.hash}`} className="flex items-center justify-between rounded-lg border border-line px-3 py-2 hover:border-signal/40">
                    <span className="mono text-sm">{short(t.hash, 8)}</span>
                    <span className="text-xs text-muted">{t.event ?? "tx"} · #{t.block.toLocaleString("en-US")}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      {hash && tx.loading && (
        <Panel title="Tracing on QIE mainnet…">
          <Skeleton lines={6} />
          <p className="mt-4 text-xs text-faint">callTracer + prestateTracer + end-of-block state reads. Usually 2 to 4 seconds.</p>
        </Panel>
      )}
      {hash && tx.error && <ErrorBox error={tx.error} retry={tx.reload} />}
      {tx.data && <Result e={tx.data} />}
    </div>
  );
}

function Result({ e }: { e: TxExplanation }) {
  return (
    <div className="enter space-y-6">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-5">
        {[
          <Stat key="s" label="Status" value={<span className={e.status === "success" ? "text-ok" : "text-crit"}>{e.status}</span>} sub={new Date(e.timestamp * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC"} />,
          <Stat key="b" label="Block" value={e.block.toLocaleString("en-US")} sub={`${e.txsInBlock} tx in block`} />,
          <Stat key="g" label="Gas used" value={e.gasUsed.toLocaleString("en-US")} sub={`fee ${units(e.feeWei, 18, 6)} QIEV3`} />,
          <Stat key="c" label="Call frames" value={e.frameCount} sub={`max depth ${e.maxDepth}`} />,
          <Stat key="f" label="Findings" value={e.findings.length} sub={e.findings.filter((f) => f.severity === "high" || f.severity === "critical").length + " high or critical"} />,
        ].map((s, i) => (
          <div key={i} className="bg-panel p-4">{s}</div>
        ))}
      </div>

      <Panel title="What happened" right={<a href={txUrl(e.hash)} target="_blank" rel="noreferrer" className="hover:text-signal">QIE explorer ↗</a>}>
        <ol className="space-y-2.5">
          {e.narrative.map((n, i) => (
            <li key={i} className="flex gap-3 text-[15px] leading-relaxed">
              <span className="mono mt-0.5 text-xs text-faint">{String(i + 1).padStart(2, "0")}</span>
              <span>{n.text}</span>
            </li>
          ))}
        </ol>
        <p className="mt-4 text-xs text-faint">Generated deterministically from the trace and receipt. No language model; every sentence maps to a frame, log or the transaction itself.</p>
      </Panel>

      <div className="grid gap-6 lg:grid-cols-5">
        <Panel className="lg:col-span-3" title="Call tree" right={`debug_traceTransaction · callTracer · ${e.capabilities.callTracer}`}>
          {e.tree ? <FrameView f={e.tree} /> : <p className="text-sm text-muted">The node did not return a call trace ({e.capabilities.callTracer}).</p>}
        </Panel>
        <Panel className="lg:col-span-2" title="Findings">
          <Findings items={e.findings} empty="No security-relevant patterns in this transaction." />
        </Panel>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Token transfers" right={`${e.transfers.length} from receipt logs`}>
          {!e.transfers.length ? (
            <p className="text-sm text-muted">No ERC-20 transfers.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {e.transfers.map((t) => (
                <li key={t.logIndex} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="mono font-medium">{t.formatted ?? t.amount}</span>
                  <span className="text-muted">{t.symbol ?? short(t.token)}</span>
                  <Addr a={t.from} /> <span className="text-faint">→</span> <Addr a={t.to} />
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="State changes" right="prestateTracer → end of block">
          {!e.stateChanges.length ? (
            <p className="text-sm text-muted">No balance or storage changes detected.</p>
          ) : (
            <div className="space-y-4">
              {e.stateChanges.map((s) => (
                <div key={s.address}>
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <Addr a={s.address} label={s.label} />
                    {s.balanceBefore !== s.balanceAfter && s.balanceAfter && (
                      <span className="mono text-xs text-muted">
                        {units(s.balanceBefore ?? "0", 18, 4)} → {units(s.balanceAfter, 18, 4)}
                      </span>
                    )}
                  </div>
                  {s.storage.length > 0 && (
                    <ul className="mono mt-1.5 space-y-0.5 border-l border-line pl-3 text-[11px] text-muted">
                      {s.storage.slice(0, 8).map((st) => (
                        <li key={st.slot} className="truncate" title={`${st.slot}\n${st.before}\n→ ${st.after}`}>
                          <span className="text-faint">{short(st.slot, 5)}</span> {fmtWord(st.before)} <span className="text-signal">→</span> {fmtWord(st.after)}
                        </li>
                      ))}
                      {s.storage.length > 8 && <li className="text-faint">+{s.storage.length - 8} more slots</li>}
                    </ul>
                  )}
                </div>
              ))}
              {e.txsInBlock > 1 && <p className="text-xs text-med">This block has {e.txsInBlock} transactions; "after" values are end-of-block and may include later transactions.</p>}
            </div>
          )}
        </Panel>
      </div>

      <Panel title="Event logs" right={`${e.logs.length} decoded from receipt`} pad={false}>
        <ul className="divide-y divide-line text-[13px]">
          {e.logs.map((l) => (
            <li key={l.logIndex} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
              <span className="mono w-8 text-faint">#{l.logIndex}</span>
              <span className="font-medium">{l.event ?? <span className="mono text-faint">{short(l.topic0, 6)}</span>}</span>
              <Addr a={l.address} label={l.addressLabel} />
              {l.args && <span className="mono text-xs text-muted">{Object.entries(l.args).map(([k, v]) => `${k}=${short(v, 6)}`).join("  ")}</span>}
            </li>
          ))}
          {!e.logs.length && <li className="px-4 py-3 text-muted">No logs.</li>}
        </ul>
      </Panel>
      <div className="text-xs text-faint">
        <EvidenceItem e={{ kind: "tx", hash: e.hash }} />
        <p className="mt-1">Source: {e.source === "live" ? "live QIE mainnet RPC" : "recorded fixture"} · chain {e.chainId}</p>
      </div>
    </div>
  );
}

function fmtWord(w: string) {
  const n = BigInt(w);
  return n < 10n ** 15n ? n.toString() : short(w, 6);
}

export function FrameView({ f }: { f: Frame }) {
  const [open, setOpen] = useState(f.depth < 3);
  const has = f.children.length > 0;
  return (
    <div className={f.depth ? "ml-4 border-l border-line pl-3" : ""}>
      <div className="group flex items-start gap-2 py-1 text-[13px]">
        <button onClick={() => setOpen(!open)} disabled={!has} className={`mono mt-0.5 w-4 shrink-0 text-faint ${has ? "hover:text-signal" : "opacity-0"}`} aria-label="toggle">
          {open ? "−" : "+"}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className={`mono text-[10px] uppercase ${f.type === "DELEGATECALL" ? "text-med" : f.type === "STATICCALL" ? "text-faint" : "text-low"}`}>{f.type}</span>
            <Addr a={f.to} label={f.toLabel} />
            <span className="mono">
              <span className="text-signal">{f.fn ?? (f.selector ? f.selector : "fallback")}</span>
              {f.args && <span className="text-muted">({f.args.map((a) => short(a.value, 5)).join(", ")})</span>}
            </span>
            {f.value !== "0" && <span className="mono text-xs text-med">{units(f.value)} QIE</span>}
            {f.decodedBy === "signature-db" && <span className="text-[10px] text-faint" title="Decoded from the public signature database">sigdb</span>}
          </div>
          <div className="mono text-[11px] text-faint">
            {f.gasUsed.toLocaleString("en-US")} gas · from {short(f.from)}
            {f.error && <span className="ml-2 text-crit">✕ {f.revertReason ?? f.error}</span>}
          </div>
        </div>
      </div>
      {open && f.children.map((c) => <FrameView key={c.path} f={c} />)}
    </div>
  );
}
