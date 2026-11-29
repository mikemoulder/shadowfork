// Creates a deployer key and a pause-only guardian key in .env (gitignored) if missing.
// Prints only the ADDRESSES. Fund the deployer with a little QIEV3 for gas.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const path = ".env";
let env = existsSync(path) ? readFileSync(path, "utf8") : readFileSync(".env.example", "utf8");
const get = (k: string) => env.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();
const set = (k: string, v: string) => {
  env = new RegExp(`^${k}=`, "m").test(env) ? env.replace(new RegExp(`^${k}=.*$`, "m"), `${k}=${v}`) : env + `\n${k}=${v}\n`;
};
for (const k of ["DEPLOYER_PRIVATE_KEY", "SHADOWFORK_GUARDIAN_KEY"]) if (!get(k)) set(k, generatePrivateKey());
const guardian = privateKeyToAccount(get("SHADOWFORK_GUARDIAN_KEY") as `0x${string}`).address;
set("SHADOWFORK_GUARDIAN", guardian);
writeFileSync(path, env, { mode: 0o600 });
console.log("deployer  ", privateKeyToAccount(get("DEPLOYER_PRIVATE_KEY") as `0x${string}`).address, "(fund with QIEV3 for gas)");
console.log("guardian  ", guardian, "(pause-only; fund with a little QIEV3 only if you enable live pause)");
