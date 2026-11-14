# Pace AI proxy (Cloudflare Worker)

Pace only parses brain dumps "like Goblin Tools" when it can reach the AI. Without AI it
uses the offline fallback splitter, which is careful but basic. There are two ways to turn
AI on:

1. **Pasted key** — each person pastes their own Anthropic key in Settings. Works today.
2. **This proxy** — you hold one key on Cloudflare; nobody pastes anything. Each device gets
   a daily allowance. The app already speaks to it; it just needs deploying.

The proxy accepts text only. Photo notes still need a pasted key.

## Deploy (about 10 minutes)

You need a Cloudflare account (free plan is fine), Node.js, and an Anthropic API key.

```sh
cd worker
npx wrangler login                              # opens a browser once
npx wrangler kv namespace create PACE_RL        # prints an id
```

1. Open `wrangler.toml`:
   - paste the printed id into `id = "…"` under `[[kv_namespaces]]`;
   - set `ALLOWED_ORIGINS` to the exact address Pace is served from, e.g.
     `https://pace.example.com` (no trailing slash; separate several with commas).
   - optionally change `DAILY_LIMIT` (calls per device per day; one dump sort or one
     breakdown = one call) and `GLOBAL_DAILY_LIMIT` (all devices together, a bill guard).
2. Store the key as a secret (it is never in the code or the repo):
   ```sh
   npx wrangler secret put ANTHROPIC_API_KEY
   ```
3. Deploy:
   ```sh
   npx wrangler deploy
   ```
   It prints a URL like `https://pace-ai-proxy.<your-subdomain>.workers.dev`.
4. Try it on one device first, without redeploying the app: open Pace, open the browser
   console and run
   `localStorage.setItem('pace.proxyurl', 'https://pace-ai-proxy.<your-subdomain>.workers.dev')`,
   reload, and do a brain dump. Settings should say "AI on — managed by Pace".
5. Switch everyone over: set `PROXY_URL` near the top of `adapter-ai.js` to the same URL,
   bump `CACHE` in `sw.js`, and deploy the app. (The app's Content-Security-Policy already
   allows `https://*.workers.dev`; if you use a custom domain for the Worker, add it to
   `connect-src` in `index.html`.)

## What it does

- `POST` with `{messages, max_tokens, output_config?}` and header `x-pace-device`.
- Checks the request comes from `ALLOWED_ORIGINS` (CORS), allows text messages only, caps
  input at 40,000 characters and `max_tokens` at 4096, and picks the model itself.
- Counts calls per device per UTC day in KV. Over the limit → `429 {message}`, which the app
  shows as a toast and then uses simple sorting.
- Upstream busy/overloaded → `503 {message}`; the app retries once, then falls back.
- Returns the Messages API JSON plus `remaining_today` (shown in Settings).
- Never logs prompt text — only upstream status codes.

## Checking it

`npx wrangler tail` shows live logs (status codes only). The unit tests in
`tests/unit/parsing.test.mjs` exercise the Worker's logic with a fake KV and a fake upstream.
