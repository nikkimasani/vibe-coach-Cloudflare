# Vibe Coach

A pocket coach for building apps with AI: model picker, task scoper, kickoff prompts, context window health check, per-project security checklist, tools guide and short coding lessons.

Everything runs in the browser. Progress is saved in localStorage. No API keys or backend.

## Deploy
Cloudflare Pages: build command none, the site is in `public/`, deployed by `wrangler.jsonc`.

## Progress sync
`worker.js` serves the site and a small API at `/api/sync/<code>`. Progress is stored in the KV namespace `vibe-coach-sync` (binding `SYNC`, set in `wrangler.jsonc`), keyed by a SHA-256 hash of each private 24-character sync code. The Vercel copy of the app calls this same API, so both copies share progress. Only the app's own Vercel and workers.dev addresses are allowed by CORS.

## Repo scan
`/api/scan?repo=owner/name` checks a public GitHub repo for committed .env files, leaked keys and secrets in browser code. Findings are masked. Optional: add a `GITHUB_TOKEN` secret (a fine-grained token with no extra permissions) to raise GitHub's rate limit.
