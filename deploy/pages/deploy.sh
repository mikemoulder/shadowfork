#!/usr/bin/env bash
# Deploys web/dist to Cloudflare Pages with a proxy for /rpc and /api/* to the engine on this VPS.
# Needs ~/.cloudflare.env with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.
# Re-run after the quick tunnel restarts: it picks up the current tunnel URL.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . "$HOME/.cloudflare.env"; set +a
BACKEND="${BACKEND_URL:-$(journalctl -u shadowfork-tunnel --no-pager | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1)}"
[ -n "$BACKEND" ] || { echo "no tunnel URL found"; exit 1; }
PROJECT="${PAGES_PROJECT:-shadowfork}"
echo "export const BACKEND_URL = \"$BACKEND\";" > lib/backend.js
npx --yes wrangler@4 pages project create "$PROJECT" --production-branch main >/dev/null 2>&1 || true
npx --yes wrangler@4 pages deploy ../../web/dist --project-name "$PROJECT" --branch main --commit-dirty=true
echo "backend: $BACKEND"
