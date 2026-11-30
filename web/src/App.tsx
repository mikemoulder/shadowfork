import { useEffect, useState } from "react";
import { useApi, useStream, type Health } from "./api";
import { AlertPage } from "./pages/AlertPage";
import { Overview } from "./pages/Overview";
import { Regress } from "./pages/Regress";
import { Replay } from "./pages/Replay";
import { Simulate } from "./pages/Simulate";
import { Preview } from "./pages/Preview";
import { Status } from "./pages/Status";
import { Policies } from "./pages/Policies";
import { Preflight } from "./pages/Preflight";
import { Scanner } from "./pages/Scanner";
import { TxInspector } from "./pages/TxInspector";

function useRoute() {
  const [hash, setHash] = useState(() => location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => {
      setHash(location.hash.slice(1) || "/");
      window.scrollTo({ top: 0 });
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash.split("/").filter(Boolean);
}

const NAV = [
  { href: "#/simulate", key: "simulate", label: "Simulate" },
  { href: "#/preview", key: "preview", label: "Preview" },
  { href: "#/regress", key: "regress", label: "Regression" },
  { href: "#/replay", key: "replay", label: "Replay" },
  { href: "#/monitor", key: "monitor", label: "Monitor" },
  { href: "#/tx", key: "tx", label: "Inspect" },
  { href: "#/scan", key: "scan", label: "Scan" },
  { href: "#/preflight", key: "preflight", label: "Preflight" },
  { href: "#/policies", key: "policies", label: "Policies" },
  { href: "#/status", key: "status", label: "Status" },
];

export function App() {
  const route = useRoute();
  const health = useApi<Health>("/api/health");
  const [live, setLive] = useState<Health["runtime"] | null>(null);
  const connected = useStream({ status: (s) => setLive(s) });
  const rt = live ?? health.data?.runtime;
  const page = route[0] ?? "";

  return (
    <div className="relative min-h-screen">
      <div className="grid-bg pointer-events-none absolute inset-x-0 top-0 h-80 opacity-40" />
      <header className="sticky top-0 z-20 border-b border-line bg-ink/85 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-6 px-5">
          <a href="/" className="flex items-center gap-2.5">
            <svg viewBox="0 0 32 32" className="h-6 w-6" aria-hidden>
              <g fill="var(--color-text)"><rect x="2.7" y="3.3" width="26.7" height="7.3" rx="3.7" /><rect x="2.7" y="12.3" width="18.7" height="7.3" rx="3.7" /><rect x="2.7" y="21.3" width="10.7" height="7.3" rx="3.7" /></g>
            </svg>
            <span className="text-[15px] font-semibold tracking-tight">Shadowfork</span>
          </a>
          <nav className="flex gap-1 overflow-x-auto text-[13px]" aria-label="Tools">
            {NAV.map((n) => (
              <a key={n.key} href={n.href} className={`whitespace-nowrap rounded-md px-3 py-1.5 transition-colors ${page === n.key ? "bg-panel-2 text-text" : "text-muted hover:text-text"}`}>
                {n.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto hidden items-center gap-4 text-xs text-muted md:flex">
            <span className="flex items-center gap-2">
              <span className={`h-2 w-2 rounded-full ${connected && !rt?.lastError ? "live-dot bg-ok" : "bg-med"}`} />
              {connected ? (rt?.lastError ? "degraded" : "live") : "connecting"}
            </span>
            <a href="/docs/" className="hover:text-text">Docs</a>
            <span className="mono">QIE mainnet · 1990</span>
            {rt?.head && <span className="mono text-faint">#{rt.head.toLocaleString("en-US")}</span>}
          </div>
        </div>
      </header>
      <main className="relative mx-auto max-w-7xl px-5 py-8">
        {(page === "" || page === "simulate") && <Simulate />}
        {page === "regress" && <Regress />}
        {page === "preview" && <Preview />}
        {page === "status" && <Status />}
        {page === "replay" && <Replay hash={route[1]} />}
        {page === "monitor" && <Overview health={health.data} runtime={rt ?? undefined} />}
        {page === "tx" && <TxInspector hash={route[1]} />}
        {page === "scan" && <Scanner address={route[1]} />}
        {page === "preflight" && <Preflight />}
        {page === "policies" && <Policies />}
        {page === "alert" && route[1] && <AlertPage id={route[1]} />}
      </main>
      <footer className="mx-auto max-w-7xl px-5 pb-10 text-xs text-faint">
        A local EVM over QIE's archive state, verified transaction by transaction against the QIE node. JSON-RPC endpoint at <span className="mono">/rpc</span>. Shadowfork never signs anything except an optional, pause-only guardian action.
      </footer>
    </div>
  );
}
