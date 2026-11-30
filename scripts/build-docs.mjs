// Renders docs/site/*.md into web/public/docs/*.html in the page's design system.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { marked } from "marked";

const SRC = "docs/site";
const OUT = "web/public/docs";
const ORDER = ["index", "rpc", "simulate", "preview", "regression", "verification", "qie-rules", "cli", "hardhat", "architecture"];
const GROUPS = [["Start", ["index", "rpc"]], ["Use", ["simulate", "preview", "regression", "cli", "hardhat"]], ["Reference", ["verification", "qie-rules", "architecture"]]];

const pages = Object.fromEntries(
  readdirSync(SRC).filter((f) => f.endsWith(".md")).map((f) => {
    const raw = readFileSync(join(SRC, f), "utf8");
    const m = raw.match(/^---\n([\s\S]*?)\n---\n/);
    const meta = Object.fromEntries((m?.[1] ?? "").split("\n").map((l) => [l.split(":")[0].trim(), l.slice(l.indexOf(":") + 1).trim()]));
    return [f.replace(/\.md$/, ""), { ...meta, body: raw.slice(m ? m[0].length : 0) }];
  }),
);

const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const href = (id) => (id === "index" ? "./" : `${id}.html`);

function render(id) {
  const p = pages[id];
  const toc = [];
  const renderer = new marked.Renderer();
  renderer.heading = ({ tokens, depth }) => {
    const text = marked.Parser.parseInline(tokens);
    const s = slug(text);
    if (depth === 2) toc.push({ s, text });
    return `<h${depth} id="${s}">${text}</h${depth}>`;
  };
  const html = marked.parse(p.body, { renderer });
  const i = ORDER.indexOf(id);
  const prev = i > 0 ? ORDER[i - 1] : null;
  const next = i < ORDER.length - 1 ? ORDER[i + 1] : null;
  const side = GROUPS.map(([g, ids]) => `<p class="t-label muted">${g}</p><ul>${ids.map((x) => `<li><a href="${href(x)}"${x === id ? ' aria-current="page"' : ""}>${pages[x].title}</a></li>`).join("")}</ul>`).join("");
  return `<!doctype html>
<html lang="en" data-type="software" data-radius="sharp" data-buttons="solid" data-motion>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${p.title}: Shadowfork docs</title>
<meta name="description" content="${p.summary}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#dfdedb">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Onest:wght@400..700&family=JetBrains+Mono:wght@400..500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/assets/system.css">
<link rel="stylesheet" href="/assets/motion/motion.css">
<link rel="stylesheet" href="/docs/docs.css">
</head>
<body>
<header class="nav nav--centre">
  <div class="wrap nav__bar">
    <a class="skip-link" href="#doc">Skip to content</a>
    <a class="nav__logo" href="/"><span class="mark" data-mark="stack" aria-hidden="true"></span>Shadowfork</a>
    <nav class="nav__links" aria-label="Main">
      <div class="nav__item"><a class="nav__link" href="/#product">Tracer</a></div>
      <div class="nav__item"><a class="nav__link" href="/#endpoint">Endpoint</a></div>
      <div class="nav__item"><a class="nav__link" href="/#regression">Regression</a></div>
      <div class="nav__item"><a class="nav__link" href="/docs/" aria-current="page">Docs</a></div>
    </nav>
    <div class="nav__actions"><a class="btn btn--primary" href="/app/#/simulate">Try the simulator</a></div>
    <button class="nav__toggle" type="button" aria-expanded="false" aria-label="Menu"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 5h14M2 13h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>
  </div>
</header>
<div class="wrap docs">
  <nav class="docs__side" aria-label="Docs">${side}</nav>
  <main class="doc" id="doc">
    <p class="doc__summary">${p.summary}</p>
    ${html}
    <nav class="doc__pager" aria-label="Pages">${prev ? `<a href="${href(prev)}"><span class="t-label muted">Previous</span>${pages[prev].title}</a>` : "<span></span>"}${next ? `<a class="next" href="${href(next)}"><span class="t-label muted">Next</span>${pages[next].title}</a>` : ""}</nav>
  </main>
  <aside class="docs__toc" aria-label="On this page">${toc.length ? `<p class="t-label muted">On this page</p><ul>${toc.map((t) => `<li><a href="#${t.s}">${t.text}</a></li>`).join("")}</ul>` : ""}</aside>
</div>
<footer class="docs__foot"><div class="wrap"><span>&copy; 2026 Shadowfork · MIT licence</span><a href="/">Shadowfork home</a></div></footer>
<script type="module" src="/assets/system.js"></script>
<script type="module" src="/assets/motion/motion.js"></script>
</body>
</html>
`;
}

mkdirSync(OUT, { recursive: true });
for (const id of ORDER) writeFileSync(join(OUT, id === "index" ? "index.html" : `${id}.html`), render(id));
console.log(`docs: ${ORDER.length} pages -> ${OUT}`);
