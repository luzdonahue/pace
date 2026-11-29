# Pace AI proxy (Cloudflare Worker)

Pace only parses brain dumps "like Goblin Tools" when it can reach the AI. Without AI it
uses the offline fallback splitter, which is careful but basic. There are two ways to turn
AI on:

1. **Pasted key** — each person pastes their own Anthropic key in Settings. Works today.
2. **This proxy** — you hold one key on Cloudflare; nobody pastes anything. Each device gets
   a daily allowance. The app already speaks to it; it just needs deploying.

The proxy accepts text only. Photo notes still need a pasted key.

## Deploy (about 10 minutes)

You need a Cloudflare account (the free plan is fine: the counters use a SQLite-backed
Durable Object, which the free plan includes), Node.js, and an Anthropic API key.

> These steps were written without access to Cloudflare's documentation. Before the
> first deploy, check them against the current Durable Objects "Get started" page
> (wrangler.toml `[[durable_objects.bindings]]` and `[[migrations]]` with
> `new_sqlite_classes`); if anything differs, follow Cloudflare's page.

```sh
cd worker
npx wrangler login                              # opens a browser once
```

1. Open `wrangler.toml`:
   - set `ALLOWED_ORIGINS` to the exact address Pace is served from, e.g.
     `https://pace.example.com` (no trailing slash; separate several with commas);
   - optionally change `DAILY_LIMIT` (calls per device per day; one dump sort or one
     breakdown = one call), `IP_DAILY_LIMIT` (calls per IP address per day) and
     `GLOBAL_DAILY_LIMIT` (all users together, the bill guard).
   - Leave the `[[durable_objects.bindings]]` and `[[migrations]]` blocks as they are:
     `wrangler deploy` creates the Durable Object from them. There is no KV namespace to
     create any more. (If you deployed an earlier version with `PACE_RL`, you can delete
     that KV namespace afterwards.)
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
   bump `CACHE` in `sw.js`, and deploy the app.
6. Narrow the app's Content-Security-Policy: `index.html` currently allows
   `connect-src … https://*.workers.dev` (any Worker on Cloudflare). Once the Worker is
   deployed, replace `https://*.workers.dev` with its exact URL, e.g.
   `https://pace-ai-proxy.<your-subdomain>.workers.dev`. If you use a custom domain for
   the Worker, put that instead.

## What protects the key

- **Per-IP limit** (`IP_DAILY_LIMIT`), keyed on the `CF-Connecting-IP` header that
  Cloudflare sets — a client cannot choose it. This is the real per-person limit.
- **Whole-app limit** (`GLOBAL_DAILY_LIMIT`) — caps the bill whatever happens.
- **Narrow request shape** — exactly one user message, text only, and the reply must use
  one of the JSON schemas the app uses (dump sort, breakdown); the Worker forwards its
  own copy of the schema, its own model, a fixed system prompt and capped `max_tokens`.
  Anything else is refused with 400, so the proxy is not a general-purpose model endpoint.
- **Atomic counters** — all three counters live in one Durable Object that handles one
  operation at a time: a request reserves a slot before the model is called, so parallel
  requests cannot overrun a limit.
- **Only successful calls count** — a failed or overloaded upstream call releases its
  slot, so the app's one automatic retry is not charged twice.
- **Fails closed** — if the counters cannot be read, the Worker answers 503 with a gentle
  message (and CORS headers, so the app can show it) instead of calling the model uncounted.

What does **not** protect it:

- **The origin check** (`ALLOWED_ORIGINS`). The `Origin` header is set by the client; any
  script outside a browser can send your origin. It only stops other web pages from using
  the proxy from a visitor's browser.
- **The device id** (`x-pace-device`). The app makes one up and stores it; anyone can send
  a new one with every request. The per-device limit only shares the allowance fairly
  between honest devices on one network.

## What it does

- `POST` with `{messages, max_tokens, output_config}` and header `x-pace-device`.
- Over a limit → `429 {error:{type:'quota'}, message}`, which the app shows as a toast and
  then uses simple sorting.
- Input over 40,000 characters → `413` ("too long for one go").
- Upstream busy/overloaded → `503`; the app retries once, then falls back.
- Returns the Messages API JSON plus `remaining_today` (shown in Settings).
- Never logs prompt text — only upstream status codes.

## Checking it

`npx wrangler tail` shows live logs (status codes only). The unit tests in
`tests/unit/parsing.test.mjs` exercise the Worker's logic in Node with a fake Durable
Object and a fake upstream: request shapes, oversize input, rotating device ids, parallel
requests, failed upstream calls and storage failures.

## Deploy order when the schemas change

**Deploy the Worker before the app.** The Worker refuses any schema it does not know,
so an app that sends a new schema to an old Worker would fall back to simple sorting.
The dump schema gained `same_as` (which open task an item repeats); this Worker accepts
both the current dump schema and the previous one without `same_as`, so copies of the
older app still cached on people's phones keep working. Remove the previous schema
from `cleanOutputConfig` once no older app version is in use.
