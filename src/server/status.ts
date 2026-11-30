// Continuous verification for the hosted endpoint: every hour (SHADOWFORK_VERIFY_EVERY_MIN) re-execute
// a few fresh mainnet transactions and diff them against the node. The status page shows the history,
// so "matches the node" is a live claim, not a one-off result.

import type { QieRpc } from "../core/rpc.ts";
import { sampleTransactions, verifyTx } from "../engine/verify.ts";

export interface VerifyRun {
  at: number;
  head: number;
  matched: number;
  total: number;
  frames: number;
  ms: number;
  mismatches: { hash: string; first: string }[];
}

export class StatusTracker {
  readonly started = Date.now();
  runs: VerifyRun[] = [];
  running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private rpc: QieRpc, private count = Number(process.env.SHADOWFORK_VERIFY_COUNT || 5)) {}

  start(everyMin = Number(process.env.SHADOWFORK_VERIFY_EVERY_MIN || 60)) {
    if (everyMin <= 0) return;
    const tick = async () => {
      await this.runOnce().catch(() => undefined);
      this.timer = setTimeout(tick, everyMin * 60_000);
    };
    this.timer = setTimeout(tick, 15_000); // let the server settle first
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  async runOnce(): Promise<VerifyRun | null> {
    if (this.running) return null;
    this.running = true;
    const t0 = Date.now();
    try {
      const head = await this.rpc.blockNumber();
      const txs = await sampleTransactions(this.rpc, head - 3, this.count, 6000);
      let matched = 0;
      let frames = 0;
      const mismatches: VerifyRun["mismatches"] = [];
      for (const t of txs) {
        const v = await verifyTx(this.rpc, t, { seedFromNode: false });
        frames += v.frames;
        if (v.ok) matched++;
        else mismatches.push({ hash: t.hash, first: v.mismatches[0] ?? "" });
      }
      const run = { at: Date.now(), head, matched, total: txs.length, frames, ms: Date.now() - t0, mismatches };
      this.runs = [run, ...this.runs].slice(0, 48);
      return run;
    } finally {
      this.running = false;
    }
  }

  summary() {
    const matched = this.runs.reduce((s, r) => s + r.matched, 0);
    const total = this.runs.reduce((s, r) => s + r.total, 0);
    return { since: this.started, runs: this.runs, running: this.running, matched, total };
  }
}
