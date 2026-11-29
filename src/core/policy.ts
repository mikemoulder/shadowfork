// Policy-as-code. A policy is YAML, validated strictly, hashed canonically, and evaluated
// deterministically against decoded chain events. The same content hash can be anchored in
// the on-chain PolicyRegistry so anyone can check which policy version raised an alert.

import { keccak256, toBytes, getAddress, isAddress } from "viem";
import YAML from "yaml";
import { QIE_ORACLE_FEEDS } from "./abi.ts";
import type { Evidence, Severity } from "./types.ts";

export const RULE_KINDS = [
  "ownership_changed",
  "role_granted",
  "proxy_upgraded",
  "paused",
  "unlimited_approval",
  "large_transfer",
  "liquidity_drop",
  "oracle_stale",
  "guard_blocked",
] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export const ACTIONS = ["alert", "webhook", "pause_guard"] as const;
export type Action = (typeof ACTIONS)[number];

export interface Rule {
  id: string;
  on: RuleKind;
  severity: Severity;
  actions: Action[];
  contracts?: string[];
  // large_transfer
  token?: string;
  threshold?: string; // token units, human readable (e.g. "50000")
  threshold_usd?: number;
  price_feed?: string; // QIE Oracle symbol, e.g. QIE
  max_price_age_seconds?: number;
  // liquidity_drop
  threshold_percent?: number;
  window_seconds?: number;
  // oracle_stale
  feeds?: string[];
  max_age_seconds?: number;
}

export interface Policy {
  version: 1;
  name: string;
  network: "qie-mainnet" | "qie-testnet";
  description?: string;
  contracts: string[];
  dry_run: boolean;
  rules: Rule[];
}

export interface CompiledPolicy {
  policy: Policy;
  policyId: `0x${string}`; // keccak256(name)
  contentHash: `0x${string}`; // keccak256(canonical JSON)
  canonical: string;
}

export class PolicyError extends Error {
  constructor(public issues: string[]) {
    super("Invalid policy:\n  - " + issues.join("\n  - "));
  }
}

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

export function parsePolicy(source: string): CompiledPolicy {
  let raw: unknown;
  try {
    raw = YAML.parse(source);
  } catch (e) {
    throw new PolicyError([`YAML: ${(e as Error).message}`]);
  }
  return compilePolicy(raw);
}

export function compilePolicy(raw: unknown): CompiledPolicy {
  const issues: string[] = [];
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.version !== 1) issues.push("version must be 1");
  if (typeof r.name !== "string" || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(r.name)) issues.push("name must be lowercase kebab-case, 2-64 chars");
  if (r.network !== "qie-mainnet" && r.network !== "qie-testnet") issues.push('network must be "qie-mainnet" or "qie-testnet"');
  const contracts = normAddrs(r.contracts, "contracts", issues);
  if (!Array.isArray(r.rules) || r.rules.length === 0) issues.push("rules must be a non-empty list");

  const ids = new Set<string>();
  const rules: Rule[] = [];
  for (const [i, x] of ((r.rules as unknown[]) ?? []).entries()) {
    const q = (x ?? {}) as Record<string, unknown>;
    const where = `rules[${i}]${typeof q.id === "string" ? ` (${q.id})` : ""}`;
    if (typeof q.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(q.id)) issues.push(`${where}: id must be kebab-case`);
    else if (ids.has(q.id)) issues.push(`${where}: duplicate id`);
    else ids.add(q.id);
    const on = (q.on ?? q.event) as RuleKind;
    if (!RULE_KINDS.includes(on)) issues.push(`${where}: on must be one of ${RULE_KINDS.join(", ")}`);
    const severity = (q.severity ?? defaultSeverity(on)) as Severity;
    if (!SEVERITIES.includes(severity)) issues.push(`${where}: severity must be one of ${SEVERITIES.join(", ")}`);
    const actions = (q.actions ?? ["alert"]) as Action[];
    if (!Array.isArray(actions) || actions.some((a) => !ACTIONS.includes(a))) issues.push(`${where}: actions must be from ${ACTIONS.join(", ")}`);

    const rule: Rule = { id: q.id as string, on, severity, actions: [...new Set(actions)].sort() as Action[] };
    if (q.contracts !== undefined) rule.contracts = normAddrs(q.contracts, `${where}.contracts`, issues);

    if (on === "large_transfer") {
      if (q.token !== undefined) {
        if (typeof q.token !== "string" || !isAddress(q.token)) issues.push(`${where}: token must be an address`);
        else rule.token = getAddress(q.token);
      }
      const hasUnits = q.threshold !== undefined;
      const hasUsd = q.threshold_usd !== undefined;
      if (hasUnits === hasUsd) issues.push(`${where}: set exactly one of threshold (token units) or threshold_usd`);
      if (hasUnits) {
        if (!/^\d+(\.\d+)?$/.test(String(q.threshold))) issues.push(`${where}: threshold must be a positive decimal string`);
        else rule.threshold = String(q.threshold);
      }
      if (hasUsd) {
        if (typeof q.threshold_usd !== "number" || q.threshold_usd <= 0) issues.push(`${where}: threshold_usd must be a positive number`);
        rule.threshold_usd = q.threshold_usd as number;
        if (!QIE_ORACLE_FEEDS.some((f) => f.symbol === q.price_feed)) issues.push(`${where}: threshold_usd needs price_feed, one of ${QIE_ORACLE_FEEDS.map((f) => f.symbol).join(", ")}`);
        else rule.price_feed = q.price_feed as string;
        rule.max_price_age_seconds = num(q.max_price_age_seconds, 3600, `${where}.max_price_age_seconds`, issues);
      }
    }
    if (on === "liquidity_drop") {
      rule.threshold_percent = num(q.threshold_percent, undefined, `${where}.threshold_percent`, issues);
      if (rule.threshold_percent !== undefined && (rule.threshold_percent <= 0 || rule.threshold_percent >= 100)) issues.push(`${where}: threshold_percent must be between 0 and 100`);
      rule.window_seconds = num(q.window_seconds, 300, `${where}.window_seconds`, issues);
    }
    if (on === "oracle_stale") {
      const feeds = (q.feeds ?? QIE_ORACLE_FEEDS.map((f) => f.symbol)) as string[];
      const bad = feeds.filter((f) => !QIE_ORACLE_FEEDS.some((x) => x.symbol === f));
      if (bad.length) issues.push(`${where}: unknown feeds ${bad.join(", ")}`);
      rule.feeds = [...feeds].sort();
      rule.max_age_seconds = num(q.max_age_seconds, 3600, `${where}.max_age_seconds`, issues);
    }
    if (actions.includes("pause_guard") && on === "guard_blocked") issues.push(`${where}: pause_guard on guard_blocked would loop`);
    rules.push(rule);
  }
  if (issues.length) throw new PolicyError(issues);

  const policy: Policy = {
    version: 1,
    name: r.name as string,
    network: r.network as Policy["network"],
    ...(typeof r.description === "string" ? { description: r.description } : {}),
    contracts,
    dry_run: r.dry_run !== false, // safe by default
    rules,
  };
  const canonical = canonicalJson(policy);
  return { policy, policyId: keccak256(toBytes(policy.name)), contentHash: keccak256(toBytes(canonical)), canonical };
}

function defaultSeverity(on: RuleKind): Severity {
  return ({ ownership_changed: "high", role_granted: "high", proxy_upgraded: "high", paused: "medium", unlimited_approval: "medium", large_transfer: "high", liquidity_drop: "high", oracle_stale: "high", guard_blocked: "medium" } as Record<string, Severity>)[on] ?? "medium";
}

function num(v: unknown, dflt: number | undefined, where: string, issues: string[]): number | undefined {
  if (v === undefined) {
    if (dflt === undefined) issues.push(`${where} is required`);
    return dflt;
  }
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    issues.push(`${where} must be a positive number`);
    return dflt;
  }
  return v;
}

function normAddrs(v: unknown, where: string, issues: string[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    issues.push(`${where} must be a list of addresses`);
    return [];
  }
  const out: string[] = [];
  for (const a of v) {
    if (typeof a !== "string" || !isAddress(a, { strict: false })) issues.push(`${where}: ${String(a)} is not an address`);
    else out.push(getAddress(a));
  }
  return [...new Set(out)].sort();
}

/** Sorted keys, no whitespace. Two semantically equal policies hash the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (v && typeof v === "object")
    return "{" + Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(v);
}

export function policyEvidence(c: CompiledPolicy, version: number, ruleId: string): Evidence {
  return { kind: "policy", policyId: c.policyId, version, contentHash: c.contentHash, ruleId };
}
