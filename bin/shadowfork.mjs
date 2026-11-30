#!/usr/bin/env node
// Thin launcher so `npx shadowfork` / `npm link` work without a build step.
// tsx is resolved from this package, not from the caller's folder, so npx and global installs work.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsx = import.meta.resolve("tsx");
const r = spawnSync(process.execPath, ["--import", tsx, join(root, "src/cli/main.ts"), ...process.argv.slice(2)], { stdio: "inherit", cwd: process.cwd() });
process.exit(r.status ?? 1);
