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
          "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        }
      : { Vary: "Origin" };
    if (req.method === "OPTIONS") return new Response(null, { status: allowed ? 204 : 403, headers: cors });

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
