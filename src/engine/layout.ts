// Storage layout check for upgrades. A proxy upgrade that moves, retypes or removes a state
// variable reads garbage from day one, and replaying history only catches it when the moved slot
// is touched. Comparing compiler storage layouts catches it statically, in milliseconds.
//
// Layouts come from solc's `storageLayout` output: a Hardhat build-info, a Foundry artifact with
// storageLayout, an artifact written by scripts/compile.ts, or a deployed contract's verified source
// on the QIE explorer, recompiled with the exact compiler version and settings it was verified with.

import solc from "solc";

export interface StorageVar {
  label: string;
  slot: string;
  offset: number;
  type: string;
  contract: string;
}
export interface StorageLayout {
  storage: StorageVar[];
  types: Record<string, { encoding: string; label: string; numberOfBytes: string; members?: StorageVar[] }> | null;
}

export type LayoutIssueKind = "removed" | "moved" | "retyped" | "renamed" | "inserted" | "appended";
export interface LayoutIssue {
  kind: LayoutIssueKind;
  severity: "critical" | "warning" | "ok";
  label: string;
  detail: string;
}
export interface LayoutReport {
  compatible: boolean;
  oldVars: number;
  newVars: number;
  issues: LayoutIssue[];
}

const typeLabel = (l: StorageLayout, t: string) => l.types?.[t]?.label ?? t.replace(/^t_/, "");
const typeBytes = (l: StorageLayout, t: string) => Number(l.types?.[t]?.numberOfBytes ?? 32);
const pos = (v: StorageVar) => BigInt(v.slot) * 32n + BigInt(v.offset);

export function compareLayouts(oldL: StorageLayout, newL: StorageLayout): LayoutReport {
  const issues: LayoutIssue[] = [];
  const at = (l: StorageLayout, v: StorageVar) => `slot ${v.slot}${v.offset ? ` +${v.offset}` : ""} (${typeLabel(l, v.type)})`;
  const newByPos = new Map(newL.storage.map((v) => [`${v.slot}:${v.offset}`, v]));
  const newByLabel = new Map(newL.storage.map((v) => [`${v.contract}.${v.label}`, v]));
  const lastOld = oldL.storage.reduce((m, v) => (pos(v) > m ? pos(v) : m), -1n);

  for (const o of oldL.storage) {
    const samePos = newByPos.get(`${o.slot}:${o.offset}`);
    const sameName = newByLabel.get(`${o.contract}.${o.label}`) ?? newL.storage.find((v) => v.label === o.label);
    if (samePos && samePos.label === o.label) {
      if (typeLabel(oldL, o.type) !== typeLabel(newL, samePos.type) || typeBytes(oldL, o.type) !== typeBytes(newL, samePos.type)) {
        issues.push({ kind: "retyped", severity: "critical", label: o.label, detail: `${o.label} changes type at ${at(oldL, o)}: now ${typeLabel(newL, samePos.type)}` });
      }
      continue;
    }
    if (sameName) {
      issues.push({ kind: "moved", severity: "critical", label: o.label, detail: `${o.label} moves from ${at(oldL, o)} to ${at(newL, sameName)}: the new code reads it from the wrong slot` });
      continue;
    }
    if (samePos) {
      const sameType = typeLabel(oldL, o.type) === typeLabel(newL, samePos.type);
      issues.push(
        sameType
          ? { kind: "renamed", severity: "warning", label: o.label, detail: `${o.label} at ${at(oldL, o)} is now called ${samePos.label}: same slot and type, so the data carries over` }
          : { kind: "retyped", severity: "critical", label: o.label, detail: `${at(oldL, o)} held ${o.label}; the new code puts ${samePos.label} (${typeLabel(newL, samePos.type)}) there` },
      );
      continue;
    }
    issues.push({ kind: "removed", severity: "critical", label: o.label, detail: `${o.label} at ${at(oldL, o)} is gone: its data stays in storage and a later variable may land on it` });
  }
  const oldLabels = new Set(oldL.storage.map((v) => `${v.contract}.${v.label}`));
  const oldPos = new Set(oldL.storage.map((v) => `${v.slot}:${v.offset}`));
  for (const n of newL.storage) {
    if (oldLabels.has(`${n.contract}.${n.label}`) || oldL.storage.some((o) => o.label === n.label) || oldPos.has(`${n.slot}:${n.offset}`)) continue;
    if (pos(n) <= lastOld) issues.push({ kind: "inserted", severity: "critical", label: n.label, detail: `new variable ${n.label} sits at ${at(newL, n)}, inside the old layout: it overlaps existing data` });
    else issues.push({ kind: "appended", severity: "ok", label: n.label, detail: `new variable ${n.label} appended at ${at(newL, n)}` });
  }
  return { compatible: !issues.some((i) => i.severity === "critical"), oldVars: oldL.storage.length, newVars: newL.storage.length, issues };
}

/** Pull a storage layout out of any artifact shape we know. */
export function layoutFromArtifact(a: Record<string, unknown>, contractName?: string): StorageLayout | null {
  if (a.storageLayout) return a.storageLayout as StorageLayout;
  // Hardhat build-info: { output: { contracts: { file: { Name: { storageLayout } } } } }
  const contracts = (a.output as { contracts?: Record<string, Record<string, { storageLayout?: StorageLayout }>> } | undefined)?.contracts ?? (a.contracts as Record<string, Record<string, { storageLayout?: StorageLayout }>> | undefined);
  if (contracts) {
    for (const file of Object.values(contracts)) for (const [n, c] of Object.entries(file)) if ((!contractName || n === contractName) && c.storageLayout) return c.storageLayout;
  }
  return null;
}

/** Compile a deployed contract's verified source (QIE explorer) with its exact compiler, for its layout and runtime. */
export async function layoutFromExplorer(address: string, explorer = process.env.QIE_EXPLORER || "https://mainnet.qie.digital"): Promise<{ name: string; layout: StorageLayout; compiler: string }> {
  const r = await fetch(`${explorer}/api?module=contract&action=getsourcecode&address=${address}`, { signal: AbortSignal.timeout(20_000) });
  const d = ((await r.json()) as { result: Record<string, string>[] }).result[0];
  if (!d?.SourceCode) throw new Error(`no verified source for ${address} on the explorer`);
  const name = d.ContractName;
  let sources: Record<string, { content: string }>;
  let settings: Record<string, unknown> = { optimizer: { enabled: d.OptimizationUsed === "1" || d.OptimizationUsed === "true", runs: Number(d.Runs || 200) } };
  if (d.EVMVersion && d.EVMVersion !== "default") settings.evmVersion = d.EVMVersion;
  const src = d.SourceCode.trim();
  if (src.startsWith("{")) {
    const j = JSON.parse(src.startsWith("{{") ? src.slice(1, -1) : src);
    sources = j.sources ?? j;
    if (j.settings) settings = { ...j.settings };
  } else sources = { [`${name}.sol`]: { content: src } };
  settings.outputSelection = { "*": { [name]: ["storageLayout"] } };
  const version = d.CompilerVersion.replace(/^v/, "");
  const compiler = await new Promise<typeof solc>((res, rej) => solc.loadRemoteVersion(`v${version}`, (e: Error | null, s: typeof solc) => (e ? rej(e) : res(s))));
  const out = JSON.parse(compiler.compile(JSON.stringify({ language: "Solidity", sources, settings })));
  const errs = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errs.length) throw new Error(`recompiling the verified source failed: ${errs[0].formattedMessage ?? errs[0].message}`);
  for (const file of Object.values(out.contracts as Record<string, Record<string, { storageLayout: StorageLayout }>>)) if (file[name]) return { name, layout: file[name].storageLayout, compiler: version };
  throw new Error(`contract ${name} not found in the compiled output`);
}
