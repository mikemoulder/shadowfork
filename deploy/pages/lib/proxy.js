import { BACKEND_URL } from "./backend.js";
// Forwards a request to the Shadowfork server (BACKEND_URL) and streams the answer back.
// Static pages come from web/dist on Pages; only /rpc and /api/* reach the engine.
export async function proxy({ request, env }) {
  const backend = env.BACKEND_URL || BACKEND_URL;
  if (!backend) return json(503, "BACKEND_URL is not set for this deployment");
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, backend);
  const headers = new Headers(request.headers);
  headers.set("x-forwarded-host", url.host);
  const hasBody = !["GET", "HEAD"].includes(request.method);
  try {
    const res = await fetch(target, { method: request.method, headers, body: hasBody ? request.body : undefined, redirect: "manual" });
    if (res.status === 530 || res.status === 502) return json(502, "the Shadowfork engine is unreachable right now");
    // The runtime hands us a decoded body; drop the upstream encoding so the edge negotiates per client.
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (e) {
    return json(502, "the Shadowfork engine is unreachable right now");
  }
}
const json = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
