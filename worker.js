// Vibe Coach: static site plus a small progress-sync API.
// Progress is stored in KV under a SHA-256 hash of the private sync code,
// so the stored keys never reveal anyone's code.
const ORIGINS = [
  /^https:\/\/vibe-coach-blond\.vercel\.app$/,
  /^https:\/\/vibe-coach[a-z0-9-]*-nikkimasanis-projects\.vercel\.app$/,
  /^https:\/\/vibe-coach-cloudflare\.nikkimasani\.workers\.dev$/,
  /^https:\/\/nikkimasani\.github\.io$/,
];
const MAX_BYTES = 64 * 1024;

async function sha(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);

    const origin = req.headers.get("Origin") || "";
    const allowed = ORIGINS.some((r) => r.test(origin));
    const cors = allowed
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        }
      : { Vary: "Origin" };
    if (req.method === "OPTIONS") return new Response(null, { status: allowed ? 204 : 403, headers: cors });

    if (url.pathname === "/api/ai") return ai(req, env, cors);
    if (url.pathname === "/api/scan") return scan(req, env, cors, url);
    if (url.pathname === "/api/repo") return repoInfo(req, env, cors, url);

    const m = /^\/api\/sync\/([a-z2-7]{24})$/.exec(url.pathname);
    if (!m) return json({ error: "Not found" }, 404, cors);
    const key = "p:" + (await sha(m[1]));

    if (req.method === "GET") {
      const v = await env.SYNC.get(key);
      return v
        ? new Response(v, { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } })
        : json({ error: "No progress saved for this code" }, 404, cors);
    }

    if (req.method === "PUT") {
      const body = await req.text();
      if (body.length > MAX_BYTES) return json({ error: "Progress is too large to sync" }, 413, cors);
      let o;
      try { o = JSON.parse(body); } catch (e) { return json({ error: "Invalid JSON" }, 400, cors); }
      if (!o || typeof o.updated !== "number" || !o.data || typeof o.data !== "object" || Array.isArray(o.data))
        return json({ error: "Expected { updated, data }" }, 400, cors);
      const prev = await env.SYNC.get(key, "json");
      // A newer copy already exists: return it so the device can catch up instead of overwriting.
      if (prev && prev.updated > o.updated) return json(prev, 409, cors);
      const record = { updated: o.updated, data: o.data };
      await env.SYNC.put(key, JSON.stringify(record));
      return json({ ok: true, updated: o.updated }, 200, cors);
    }

    return json({ error: "Method not allowed" }, 405, cors);
  },
};

// ---------- AI coach (Workers AI, no API key needed) ----------
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const SYSTEM = {
  generate:
    "You write prompts that a person will paste into an AI coding tool (Claude Code, Cursor, ChatGPT/Codex or GitHub Copilot). " +
    "Rewrite the draft you are given into one clear, ready-to-paste prompt. Follow these rules: state the goal in one or two sentences; " +
    "name the files or context to look at if the draft mentions any; list constraints (no new libraries unless agreed, do not touch unrelated code); " +
    "say what 'done' looks like and how to check it (a test, a build, something to click); ask for a short plan before code when the task is more than a small tweak; " +
    "include a stop rule (if the same fix fails three times, stop and explain); keep any security rules from the draft. " +
    "Do not invent file names, frameworks or requirements the draft does not mention: use a [bracketed placeholder] instead. " +
    "Reply with the improved prompt only, no preamble, under 250 words.",
  review:
    "You review prompts that a person plans to paste into an AI coding tool. Reply in exactly two parts. " +
    "Part 1, headed 'Feedback:', gives at most four short bullet points on what is missing or unclear (goal, context or files, constraints, a way to check it is done, a stop rule, security). " +
    "Part 2, headed 'Improved prompt:', gives the rewritten prompt, ready to paste. Do not invent details: use [bracketed placeholders]. Keep it under 300 words in total.",
  ask:
    "You are the tutor inside Vibe Coach, a course on building apps with AI safely. Answer the learner's question in plain, friendly language, " +
    "in at most 150 words, using the course notes provided as your main source. If the notes do not cover it, say so briefly and give a careful general answer. " +
    "Never ask for or repeat API keys, passwords or other secrets. Never tell the learner to disable security checks."
};
const LIMITS = { input: 4000, context: 9000, history: 6 };

async function ai(req, env, cors) {
  if (req.method !== "POST") return json({ error: "Use POST" }, 405, cors);
  if (!env.AI) return json({ error: "The AI service is not set up yet." }, 503, cors);
  const ip = req.headers.get("CF-Connecting-IP") || "anon";
  if (env.AI_LIMIT) {
    const { success } = await env.AI_LIMIT.limit({ key: "ai:" + ip });
    if (!success) return json({ error: "Too many requests. Wait a minute and try again." }, 429, cors);
  }
  let o;
  try { o = await req.json(); } catch (e) { return json({ error: "Invalid JSON" }, 400, cors); }
  const mode = o && o.mode;
  if (!SYSTEM[mode]) return json({ error: "Unknown mode" }, 400, cors);
  const input = String(o.input || "").trim();
  if (!input) return json({ error: "Type something first." }, 400, cors);
  if (input.length > LIMITS.input) return json({ error: "That is too long. Keep it under 4,000 characters." }, 413, cors);
  const context = String(o.context || "").slice(0, LIMITS.context);
  const messages = [{ role: "system", content: SYSTEM[mode] + (context ? "\n\nCourse notes:\n" + context : "") }];
  if (mode === "ask" && Array.isArray(o.history)) {
    for (const h of o.history.slice(-LIMITS.history)) {
      if (h && (h.role === "user" || h.role === "assistant") && typeof h.content === "string")
        messages.push({ role: h.role, content: h.content.slice(0, 1500) });
    }
  }
  messages.push({ role: "user", content: mode === "ask" ? input : (o.tool ? "Tool: " + String(o.tool).slice(0, 40) + "\n\n" : "") + "Draft:\n" + input });
  try {
    const r = await env.AI.run(MODEL, { messages, max_tokens: 900, temperature: 0.3 });
    const text = (r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "";
    if (!text) return json({ error: "The AI returned nothing. Try again." }, 502, cors);
    return json({ text: String(text).trim() }, 200, cors);
  } catch (e) {
    return json({ error: "The AI is busy right now. Try again in a moment." }, 502, cors);
  }
}

// ---------- Repo security scan (public GitHub repos, current files only) ----------
// Reports where a secret appears, with the value masked. It never returns a full secret.
const SCAN_MAX_FILES = 40; // keeps the scan within Workers subrequest limits
const TEXT_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|py|json|ya?ml|toml|html?|vue|svelte|rb|go|php|java|kt|swift|cs|sh|txt|md|ini|cfg|conf|properties|tf)$/i;
const SKIP_DIR = /(^|\/)(node_modules|dist|build|\.next|out|vendor|coverage|\.git|\.vercel|\.wrangler)\//;
const SKIP_FILE = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.js|\.map)$/i;
const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/;
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/i;
const RULES = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/g, "high"],
  ["OpenAI API key", /sk-(?:proj-|svcacct-)?(?!ant-)[A-Za-z0-9_-]{32,}/g, "high"],
  ["Stripe live secret key", /sk_live_[0-9A-Za-z]{16,}/g, "high"],
  ["Stripe test secret key", /sk_test_[0-9A-Za-z]{16,}/g, "medium"],
  ["AWS access key", /AKIA[0-9A-Z]{16}/g, "high"],
  ["GitHub token", /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, "high"],
  ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/g, "high"],
  ["Private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, "high"],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/g, "medium"],
  ["Secret in a public (browser) env variable", /\b(?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|PUBLIC)_[A-Z0-9_]*(?:SECRET|PRIVATE|SERVICE_ROLE|PASSWORD)[A-Z0-9_]*/g, "high"],
  ["Hard-coded secret", /\b(?:api[_-]?key|secret|token|password|passwd|client[_-]?secret|auth[_-]?key)["']?\s*[:=]\s*["']([A-Za-z0-9_\-\/+=.]{16,})["']/gi, "medium"]
];
const FIX = {
  high: "Remove it from the code, rotate it in the provider's dashboard (treat it as leaked), and load it from a server-side environment variable.",
  medium: "Check whether this is a real secret. If it is, move it to a server-side environment variable and rotate it.",
  env: "Delete the file from the repo, add .env to .gitignore, and rotate every key it contained.",
  gitignore: "Add .env and .env.* to .gitignore so secrets can't be committed by accident."
};
const PLACEHOLDER = /(your[_-]|xxx|example|placeholder|changeme|<|\$\{|process\.env|import\.meta\.env|dummy|test123|sk-\.\.\.)/i;
function mask(v) { v = String(v); return v.length <= 8 ? v.slice(0, 2) + "…" : v.slice(0, 4) + "…" + v.slice(-2) + " (" + v.length + " chars)"; }
function b64url(s) { try { return JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4))); } catch (e) { return null; } }

async function scan(req, env, cors, url) {
  if (req.method !== "GET") return json({ error: "Use GET" }, 405, cors);
  const repo = (url.searchParams.get("repo") || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) return json({ error: "Enter a repo as owner/name, for example nikkimasani/vibe-coach." }, 400, cors);
  const ip = req.headers.get("CF-Connecting-IP") || "anon";
  if (env.AI_LIMIT) { const { success } = await env.AI_LIMIT.limit({ key: "scan:" + ip }); if (!success) return json({ error: "Too many scans. Wait a minute and try again." }, 429, cors); }
  const headers = { "User-Agent": "vibe-coach-scan", Accept: "application/vnd.github+json" };
  if (env.GITHUB_TOKEN) headers.Authorization = "Bearer " + env.GITHUB_TOKEN;
  const gh = (p) => fetch("https://api.github.com" + p, { headers });
  const info = await gh("/repos/" + repo);
  if (info.status === 404) return json({ error: "Repo not found. The scan only works on public repos." }, 404, cors);
  if (info.status === 403 || info.status === 429) return json({ error: "GitHub's limit for anonymous scans was reached. Try again later, or add a GITHUB_TOKEN secret to the Cloudflare worker." }, 503, cors);
  if (!info.ok) return json({ error: "GitHub didn't respond. Try again in a moment." }, 502, cors);
  const meta = await info.json();
  if (meta.private) return json({ error: "That repo is private. The scan only works on public repos." }, 400, cors);
  const branch = meta.default_branch || "main";
  const treeRes = await gh("/repos/" + repo + "/git/trees/" + encodeURIComponent(branch) + "?recursive=1");
  if (!treeRes.ok) return json({ error: "Couldn't read the file list from GitHub. Try again later." }, 502, cors);
  const tree = await treeRes.json();
  const blobs = (tree.tree || []).filter((f) => f.type === "blob");
  const findings = [];
  const envFiles = blobs.filter((f) => ENV_FILE.test(f.path) && !ENV_EXAMPLE.test(f.path));
  for (const f of envFiles) findings.push({ sev: "high", rule: "A .env file is committed", path: f.path, line: 0, sample: "", fix: FIX.env });
  for (const f of blobs.filter((f) => /\.(pem|p12|pfx|key)$|(^|\/)id_(rsa|ed25519)$/.test(f.path))) findings.push({ sev: "high", rule: "Key file is committed", path: f.path, line: 0, sample: "", fix: FIX.env });
  const gi = blobs.find((f) => f.path === ".gitignore");
  const raw = (p) => fetch("https://raw.githubusercontent.com/" + repo + "/" + encodeURIComponent(branch) + "/" + p.split("/").map(encodeURIComponent).join("/"), { headers: { "User-Agent": "vibe-coach-scan" } });
  let gitignoreOk = false;
  if (gi) { try { const t = await (await raw(".gitignore")).text(); gitignoreOk = /(^|\n)\s*\/?\.env(\*|\.\*|\b)/.test(t); } catch (e) {} }
  if (!gitignoreOk) findings.push({ sev: "medium", rule: gi ? ".gitignore doesn't cover .env files" : "No .gitignore file", path: ".gitignore", line: 0, sample: "", fix: FIX.gitignore });
  const candidates = blobs.filter((f) => (TEXT_EXT.test(f.path) || ENV_FILE.test(f.path)) && !SKIP_DIR.test(f.path) && !SKIP_FILE.test(f.path) && (f.size || 0) < 150000);
  const score = (p) => (ENV_FILE.test(p) ? 0 : /(config|secret|key|env|auth|api|supabase|firebase|stripe|server|worker|lib)/i.test(p) ? 1 : /\.(md|txt)$/i.test(p) ? 3 : 2);
  candidates.sort((a, b) => score(a.path) - score(b.path) || a.path.length - b.path.length);
  const pick = candidates.slice(0, SCAN_MAX_FILES);
  const texts = await Promise.all(pick.map(async (f) => { try { const r = await raw(f.path); return r.ok ? [f.path, await r.text()] : null; } catch (e) { return null; } }));
  for (const item of texts) {
    if (!item) continue;
    const [path, text] = item;
    const lines = text.split("\n");
    const seen = new Set();
    lines.forEach((ln, i) => {
      if (ln.length > 2000) return;
      for (const [name, re, sev] of RULES) {
        re.lastIndex = 0; let m;
        while ((m = re.exec(ln))) {
          const val = m[1] || m[0];
          if (name === "Hard-coded secret" && PLACEHOLDER.test(ln)) continue;
          if (name !== "Secret in a public (browser) env variable" && PLACEHOLDER.test(val)) continue;
          const key = name + ":" + i; if (seen.has(key)) continue; seen.add(key);
          const browser = /(^|\/)(public|static|www)\//.test(path) || /\.html?$/.test(path);
          findings.push({ sev, rule: name + (browser ? " (in browser code)" : ""), path, line: i + 1, sample: name.startsWith("Secret in a public") ? m[0] : mask(val), fix: name.startsWith("Secret in a public") ? "Variables with this prefix are bundled into browser code. Rename it without the public prefix and read it only on the server." : FIX[sev] });
        }
      }
      const jwts = ln.match(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g) || [];
      for (const t of jwts) { const p = b64url(t.split(".")[1]); if (p && p.role === "service_role") findings.push({ sev: "high", rule: "Supabase service_role key", path, line: i + 1, sample: mask(t), fix: "This key bypasses all database rules. Rotate it in Supabase now and use it only in server code." }); }
    });
    if (findings.length > 60) break;
  }
  const order = { high: 0, medium: 1 };
  findings.sort((a, b) => order[a.sev] - order[b.sev]);
  return json({ repo, branch, url: meta.html_url, totalFiles: blobs.length, scanned: texts.filter(Boolean).length, candidates: candidates.length, gitignoreOk, envCommitted: envFiles.length > 0, findings: findings.slice(0, 60), scannedAt: Date.now() }, 200, cors);
}

// Project from GitHub: reads a public repo's metadata, root files, package.json and README
// and suggests project memory fields. Nothing is stored.
const STACKS = [["next","Next.js"],["nuxt","Nuxt"],["@sveltejs/kit","SvelteKit"],["astro","Astro"],["@remix-run/react","Remix"],["react","React"],["vue","Vue"],["svelte","Svelte"],["vite","Vite"],["express","Express"],["hono","Hono"],["tailwindcss","Tailwind"],["typescript","TypeScript"],["@supabase/supabase-js","Supabase"],["firebase","Firebase"],["prisma","Prisma"],["drizzle-orm","Drizzle"],["stripe","Stripe"],["@anthropic-ai/sdk","Anthropic API"],["openai","OpenAI API"]];
function readmeAbout(md) {
  const lines = String(md || "").split("\n").map((l) => l.trim());
  for (const l of lines) {
    if (!l || /^(#|!\[|\[!\[|<|>|```|---|\||-\s|\*\s|\d+\.\s)/.test(l)) continue;
    const t = l.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "").trim();
    if (t.length > 20) return t.slice(0, 220);
  }
  return "";
}
async function repoInfo(req, env, cors, url) {
  if (req.method !== "GET") return json({ error: "Use GET" }, 405, cors);
  const repo = (url.searchParams.get("repo") || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) return json({ error: "Enter a repo as owner/name, for example nikkimasani/vibe-coach." }, 400, cors);
  const ip = req.headers.get("CF-Connecting-IP") || "anon";
  if (env.AI_LIMIT) { const { success } = await env.AI_LIMIT.limit({ key: "repo:" + ip }); if (!success) return json({ error: "Too many lookups. Wait a minute and try again." }, 429, cors); }
  const headers = { "User-Agent": "vibe-coach-repo", Accept: "application/vnd.github+json" };
  if (env.GITHUB_TOKEN) headers.Authorization = "Bearer " + env.GITHUB_TOKEN;
  const gh = (p) => fetch("https://api.github.com" + p, { headers });
  const info = await gh("/repos/" + repo);
  if (info.status === 404) return json({ error: "Repo not found. This only works on public repos." }, 404, cors);
  if (info.status === 403 || info.status === 429) return json({ error: "GitHub's limit for anonymous lookups was reached. Try again later." }, 503, cors);
  if (!info.ok) return json({ error: "GitHub didn't respond. Try again in a moment." }, 502, cors);
  const meta = await info.json();
  if (meta.private) return json({ error: "That repo is private. This only works on public repos." }, 400, cors);
  const branch = meta.default_branch || "main";
  const treeRes = await gh("/repos/" + repo + "/git/trees/" + encodeURIComponent(branch));
  const root = treeRes.ok ? ((await treeRes.json()).tree || []).map((f) => f.path) : [];
  const has = (n) => root.indexOf(n) >= 0;
  const raw = async (p) => { try { const r = await fetch("https://raw.githubusercontent.com/" + repo + "/" + encodeURIComponent(branch) + "/" + p, { headers: { "User-Agent": "vibe-coach-repo" } }); return r.ok ? await r.text() : ""; } catch (e) { return ""; } };
  const readmeName = root.find((n) => /^readme(\.md|\.markdown|\.txt)?$/i.test(n));
  const [pkgText, readme] = await Promise.all([has("package.json") ? raw("package.json") : "", readmeName ? raw(readmeName) : ""]);
  let pkg = null; try { pkg = pkgText ? JSON.parse(pkgText) : null; } catch (e) {}
  const deps = pkg ? Object.assign({}, pkg.dependencies, pkg.devDependencies) : {};
  const stack = [];
  for (const [d, n] of STACKS) if (deps[d] && !(n === "React" && stack.some((x) => /Next|Remix/.test(x))) && !(n === "Svelte" && stack.indexOf("SvelteKit") >= 0) && !(n === "Vue" && stack.indexOf("Nuxt") >= 0)) stack.push(n);
  if (!pkg && root.some((n) => /\.html$/.test(n))) stack.push("Plain HTML, CSS and JavaScript");
  if (has("requirements.txt") || has("pyproject.toml")) stack.push("Python");
  if (root.some((n) => /^wrangler\.(toml|json|jsonc)$/.test(n))) stack.push("Cloudflare Workers");
  if (has("vercel.json") || /vercel\.app/.test(meta.homepage || "")) stack.push("Vercel");
  const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
  const sc = (pkg && pkg.scripts) || {};
  const cmd = (k) => (sc[k] ? (pm === "npm" && (k === "test" || k === "start") ? "npm " + k : pm + " run " + k) : "");
  return json({
    repo: meta.full_name, about: (meta.description || (pkg && pkg.description) || readmeAbout(readme) || "").slice(0, 240),
    stack: stack.join(", "), live: meta.homepage || "", run: cmd("dev") || cmd("start"), build: cmd("build"), test: cmd("test"),
    language: meta.language || "", files: root.slice(0, 60),
  }, 200, cors);
}
