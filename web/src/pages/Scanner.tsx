import { units, useApi, type ScanReport } from "../api";
import { Addr, ErrorBox, Findings, Panel, SearchBar, Skeleton, Stat } from "../ui";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const GRADE: Record<string, string> = { A: "text-ok", B: "text-signal", C: "text-med", D: "text-high", F: "text-crit" };

const EXAMPLES = [
  { a: "0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5", l: "QUSDC" },
  { a: "0x0087904d95bee9e5f24dc8852804b547981a9139", l: "WQIE" },
  { a: "0x73a3ccf7da7e473ed2e9994ae764f0e30f4e4dfe", l: "QIEDEX-LP" },
  { a: "0x4bb7012Fbc79fE4Ae9B664228977b442b385500d", l: "Oracle ETH/USD" },
];

export function Scanner({ address }: { address?: string }) {
  const r = useApi<ScanReport>(address && ADDR.test(address) ? `/api/scan/${address}` : null, [address]);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Contract risk scan</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Works without verified source: reads bytecode, EIP-1967 proxy slots, ownership and live state on QIE mainnet, then reports who can change what. The same scan runs in CI with <span className="mono">shadowfork scan --fail-on high</span>.
        </p>
      </div>
      <SearchBar placeholder="0x… contract address" initial={address ?? ""} pattern={ADDR} button="Scan" onSubmit={(a) => (location.hash = `#/scan/${a}`)} />
      {!address && (
        <div className="flex flex-wrap gap-2 text-sm">
          <span className="text-faint">Try:</span>
          {EXAMPLES.map((e) => (
            <a key={e.a} href={`#/scan/${e.a}`} className="rounded-md border border-line px-2.5 py-1 text-muted hover:border-signal/40 hover:text-text">
              {e.l}
            </a>
          ))}
        </div>
      )}
      {address && r.loading && <Panel title="Reading bytecode and state…"><Skeleton lines={5} /></Panel>}
      {r.error && <ErrorBox error={r.error} retry={r.reload} />}
      {r.data && <Report s={r.data} />}
    </div>
  );
}

function Report({ s }: { s: ScanReport }) {
  return (
    <div className="enter space-y-6">
      <div className="grid gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-[200px_1fr]">
        <div className="flex flex-col items-center justify-center bg-panel p-6">
          <div className={`text-6xl font-bold ${GRADE[s.grade]}`}>{s.grade}</div>
          <div className="mt-1 text-sm text-muted">{s.score}/100</div>
        </div>
        <div className="grid grid-cols-2 gap-px bg-line md:grid-cols-4">
          <div className="bg-panel p-4"><Stat label="Kind" value={<span className="text-base">{s.kind}</span>} sub={`${s.codeSize.toLocaleString("en-US")} bytes`} /></div>
          <div className="bg-panel p-4"><Stat label="Owner" value={<span className="text-base">{s.ownerKind ?? "none found"}</span>} sub={s.owner ? <Addr a={s.owner} /> : "no owner()"} /></div>
          <div className="bg-panel p-4"><Stat label="Token" value={<span className="text-base">{s.token?.symbol ?? "n/a"}</span>} sub={s.token?.totalSupply && s.token.decimals !== undefined ? `supply ${units(s.token.totalSupply, s.token.decimals, 2)}` : s.token?.name} /></div>
          <div className="bg-panel p-4"><Stat label="Pinned block" value={<span className="text-base">{s.block.toLocaleString("en-US")}</span>} sub={new Date(s.scannedAt).toLocaleTimeString()} /></div>
          {s.implementation && (
            <div className="col-span-2 bg-panel p-4 md:col-span-4">
              <span className="text-xs text-faint">Implementation </span><Addr a={s.implementation} />
              {s.proxyAdmin && <><span className="ml-4 text-xs text-faint">Admin </span><Addr a={s.proxyAdmin} /></>}
            </div>
          )}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <div className="space-y-6 lg:col-span-3">
          <Panel title={`Findings (${s.findings.length})`}>
            <Findings items={s.findings} empty="No centralization, upgrade or dangerous-opcode risks found." />
          </Panel>
          {s.roles && (
            <Panel title="Current role holders" right={`deployed at block ${s.roles.deploymentBlock.toLocaleString("en-US")} (archive binary search)`}>
              {!s.roles.holders.length ? <p className="text-sm text-muted">No roles from the deployment window are still held.</p> : (
                <ul className="space-y-2 text-sm">
                  {s.roles.holders.map((h) => (
                    <li key={h.roleId + h.account} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="mono text-med">{h.role}</span>
                      <Addr a={h.account} />
                      <span className={`text-xs ${h.kind === "eoa" ? "text-high" : "text-ok"}`}>{h.kind === "eoa" ? "single key (EOA)" : "contract"}</span>
                      <span className="text-xs text-faint">hasRole() verified</span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}
        </div>
        <Panel className="lg:col-span-2" title={`Dispatcher selectors (${s.selectors.length})`} right="from PUSH4/EQ in bytecode" pad={false}>
          <ul className="scroll-thin max-h-[440px] divide-y divide-line overflow-y-auto text-[13px]">
            {[...s.selectors].sort((a, b) => Number(b.privileged) - Number(a.privileged)).map((x) => (
              <li key={x.selector} className="flex items-center gap-3 px-4 py-1.5" title={x.why}>
                <span className="mono text-faint">{x.selector}</span>
                <span className={`mono truncate ${x.privileged ? "text-med" : "text-muted"}`}>{x.signature ?? "unknown"}</span>
                {x.privileged && <span className="ml-auto text-[10px] uppercase text-med">privileged</span>}
              </li>
            ))}
          </ul>
          {Object.keys(s.dangerousOpcodes).length > 0 && (
            <p className="border-t border-line px-4 py-2 text-[11px] text-faint">
              Opcodes: {Object.entries(s.dangerousOpcodes).map(([k, v]) => `${k}×${v}`).join("  ")}
            </p>
          )}
        </Panel>
      </div>
    </div>
  );
}
