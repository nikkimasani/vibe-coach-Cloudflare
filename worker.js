// Vibe Coach: static site plus a small progress-sync API.
// Progress is stored in KV under a SHA-256 hash of the private sync code,
// so the stored keys never reveal anyone's code.
const ORIGINS = [
  /^https:\/\/vibe-coach-blond\.vercel\.app$/,
  /^https:\/\/vibe-coach[a-z0-9-]*-nikkimasanis-projects\.vercel\.app$/,
  /^https:\/\/vibe-coach-cloudflare\.nikkimasani\.workers\.dev$/,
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
