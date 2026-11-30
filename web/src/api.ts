// Browser -> API seam. Every page fetches through here.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Alert, OracleStatus, ScanReport, TxExplanation } from "../../src/core/types";

export type { Alert, OracleStatus, ScanReport, TxExplanation };
export type { Evidence, Finding, Frame, Severity } from "../../src/core/types";

export class ApiError extends Error {
  constructor(message: string, public status: number, public body?: unknown) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `HTTP ${res.status}`, res.status, body);
  return body as T;
}

export interface Health {
  ok: boolean;
  chain: { id: number; network: string; explorer: string };
  mode: string;
  runtime: { head: number | null; indexedTo: number | null; lagBlocks: number | null; lastTickAt: number | null; lastError: string | null; eventsIndexed: number; alertsRaised: number; oracleSweepAt: number | null; running: boolean };
  endpoints: { url: string; ok: number; failed: number; lastLatencyMs: number | null; lastError: string | null; lastOkAt: number | null }[];
  unsupportedMethods: string[];
}

export interface Loadable<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

export function useApi<T>(path: string | null, deps: unknown[] = []): Loadable<T> {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: !!path });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    api<T>(path)
      .then((data) => live && setState({ data, loading: false }))
      .catch((e: Error) => live && setState({ error: e.message, loading: false }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, n, ...deps]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

/** Live stream from /api/stream (Server-Sent Events). */
export function useStream(handlers: Partial<Record<"alert" | "event" | "status" | "oracles", (d: any) => void>>) {
  const ref = useRef(handlers);
  ref.current = handlers;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    for (const k of ["alert", "event", "status", "oracles"] as const) es.addEventListener(k, (m) => ref.current[k]?.(JSON.parse((m as MessageEvent).data)));
    return () => es.close();
  }, []);
  return connected;
}

// ── formatting ──
export const short = (a?: string | null, n = 4) => (!a ? "" : a.length <= 2 * n + 4 ? a : `${a.slice(0, n + 2)}…${a.slice(-n)}`);
export function ago(ts: number) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h ago`;
  return `${(s / 86400).toFixed(1)}d ago`;
}
export function dur(s: number) {
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}
export function units(v: string | bigint, decimals = 18, frac = 4) {
  const b = typeof v === "bigint" ? v : BigInt(v);
  const neg = b < 0n;
  const a = neg ? -b : b;
  const base = 10n ** BigInt(decimals);
  const w = (a / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const f = (a % base).toString().padStart(decimals, "0").slice(0, frac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${w}${f ? "." + f : ""}`;
}
export const EXPLORER = "https://mainnet.qie.digital";
export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;

/** JSON-RPC to the Shadowfork endpoint served by this same server. */
let rpcId = 0;
export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new ApiError(body.error.message, res.status, body.error);
  return body.result as T;
}
