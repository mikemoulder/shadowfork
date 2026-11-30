import type { ReactNode } from "react";
import { addrUrl, short, txUrl, type Evidence, type Finding, type Severity } from "./api";

export const SEV: Record<Severity, { label: string; cls: string; dot: string }> = {
  critical: { label: "Critical", cls: "text-crit border-crit/40 bg-crit/10", dot: "bg-crit" },
  high: { label: "High", cls: "text-high border-high/40 bg-high/10", dot: "bg-high" },
  medium: { label: "Medium", cls: "text-med border-med/40 bg-med/10", dot: "bg-med" },
  low: { label: "Low", cls: "text-low border-low/40 bg-low/10", dot: "bg-low" },
  info: { label: "Info", cls: "text-muted border-line bg-panel-2", dot: "bg-faint" },
};

export function Sev({ s }: { s: Severity }) {
  return <span className={`inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide ${SEV[s].cls}`}>{SEV[s].label}</span>;
}

export function Panel({ title, right, children, className = "", pad = true }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={`rounded-xl border border-line bg-panel ${className}`}>
      {(title || right) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-medium text-muted">{title}</h2>
          <div className="text-xs text-faint">{right}</div>
        </header>
      )}
      <div className={pad ? "p-4" : ""}>{children}</div>
    </section>
  );
}

export function Addr({ a, label, link = true }: { a?: string | null; label?: string; link?: boolean }) {
  if (!a) return <span className="text-faint">none</span>;
  const inner = (
    <>
      {label && <span className="mr-1.5 font-sans text-text">{label}</span>}
      <span className={label ? "text-faint" : ""}>{short(a)}</span>
    </>
  );
  return link ? (
    <a href={addrUrl(a)} target="_blank" rel="noreferrer" title={a} className="mono hover:text-signal">
      {inner}
    </a>
  ) : (
    <span className="mono" title={a}>
      {inner}
    </span>
  );
}

export function TxLink({ h, internal = true }: { h: string; internal?: boolean }) {
  return (
    <span className="mono inline-flex items-center gap-2">
      {internal ? (
        <a href={`#/tx/${h}`} className="hover:text-signal" title={h}>
          {short(h, 6)}
        </a>
      ) : (
        short(h, 6)
      )}
      <a href={txUrl(h)} target="_blank" rel="noreferrer" className="text-faint hover:text-signal" title="Open in QIE explorer">
        ↗
      </a>
    </span>
  );
}

export function EvidenceItem({ e }: { e: Evidence }) {
  const k = <span className="mr-2 inline-block w-16 text-[10px] uppercase tracking-wider text-faint">{e.kind}</span>;
  switch (e.kind) {
    case "tx":
      return <div>{k}<TxLink h={e.hash} /></div>;
    case "frame":
      return <div>{k}<span className="mono">call frame {e.path}</span> in <TxLink h={e.hash} /></div>;
    case "log":
      return <div>{k}<span className="mono">log #{e.logIndex}</span> from <Addr a={e.address} /> in <TxLink h={e.hash} /></div>;
    case "storage":
      return <div>{k}<span className="mono">slot {short(e.slot, 6)} = {short(e.value, 6)}</span> on <Addr a={e.address} /> @ {String(e.block)}</div>;
    case "call":
      return <div>{k}<span className="mono">{e.fn} → {short(e.result, 8)}</span> on <Addr a={e.address} /> @ {String(e.block)}</div>;
    case "bytecode":
      return <div>{k}<span className="mono">{e.opcode} at pc {e.pc}</span> in <Addr a={e.address} /></div>;
    case "selector":
      return <div>{k}<span className="mono">{e.selector} {e.signature}</span> in <Addr a={e.address} /></div>;
    case "oracle":
      return <div>{k}<span className="mono">round {e.roundId}, answer {e.answer}, updated {new Date(e.updatedAt * 1000).toISOString().replace(".000", "")}</span> <Addr a={e.address.startsWith("0x") ? e.address : undefined} /></div>;
    case "policy":
      return <div>{k}<span className="mono">rule {e.ruleId} · v{e.version} · {short(e.contentHash, 6)}</span></div>;
  }
}

export function Findings({ items, empty = "No findings." }: { items: Finding[]; empty?: string }) {
  if (!items.length) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className="divide-y divide-line">
      {items.map((f) => (
        <li key={f.id} className="py-3 first:pt-0 last:pb-0">
          <div className="flex items-start gap-3">
            <Sev s={f.severity} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{f.title}</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted">{f.detail}</p>
              {f.evidence.length > 0 && (
                <div className="mt-2 space-y-1 border-l border-line pl-3 text-xs text-muted">
                  {f.evidence.map((e, i) => (
                    <EvidenceItem key={i} e={e} />
                  ))}
                </div>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="space-y-2.5" aria-busy="true">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="h-3.5 animate-pulse rounded bg-panel-2" style={{ width: `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}

export function ErrorBox({ error, retry }: { error: string; retry?: () => void }) {
  return (
    <div className="rounded-lg border border-crit/30 bg-crit/5 p-3 text-sm">
      <p className="text-crit">Something went wrong</p>
      <p className="mono mt-1 break-all text-muted">{error}</p>
      {retry && (
        <button onClick={retry} className="mt-2 text-xs text-text underline decoration-line underline-offset-4 hover:decoration-signal">
          Try again
        </button>
      )}
    </div>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wider text-faint">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
    </div>
  );
}

export function SearchBar({ placeholder, initial = "", onSubmit, pattern, button = "Inspect" }: { placeholder: string; initial?: string; onSubmit: (v: string) => void; pattern: RegExp; button?: string }) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const v = (new FormData(e.currentTarget).get("q") as string).trim();
        if (pattern.test(v)) onSubmit(v);
      }}
      className="flex gap-2"
    >
      <input
        name="q"
        defaultValue={initial}
        key={initial}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        className="mono h-11 min-w-0 flex-1 rounded-lg border border-line bg-ink px-3 text-sm outline-none placeholder:text-faint focus:border-signal/60"
      />
      <button className="h-11 rounded-lg bg-signal px-5 text-sm font-medium text-white hover:brightness-110">{button}</button>
    </form>
  );
}
