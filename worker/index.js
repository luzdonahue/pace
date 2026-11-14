/* Pace managed AI proxy (Cloudflare Worker).
   Holds the Anthropic key as a secret so nobody pastes one into the app.
   Contract with adapter-ai.js (_proxyCall):
     POST {messages, max_tokens, output_config?}  header x-pace-device: <8–64 [A-Za-z0-9-]>
     200 → upstream Messages API JSON + {remaining_today}
     429 → {message}  (this device's daily allowance is used up)
     5xx → {message}  (upstream busy / misconfigured; the app retries once, then falls back)
   Privacy: prompt text is never logged — only status codes. */

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_INPUT_CHARS = 40000;
const MAX_OUT_TOKENS = 4096;
const QUOTA_MSG = "You've used today's AI sorting — it resets tomorrow. Simple sorting still works.";

function allowedOrigin(request, env){
  const origin = request.headers.get('origin') || '';
  const list = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : null;
}
function cors(origin){
  return origin ? {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-pace-device',
    'access-control-max-age': '86400',
    'vary': 'Origin'
  } : { 'vary': 'Origin' };
}
function json(status, obj, origin){
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...cors(origin) } });
}
function utcDay(now){ return new Date(now).toISOString().slice(0, 10); }

// Text-only messages, nothing else passes through.
function cleanMessages(messages){
  if(!Array.isArray(messages) || !messages.length || messages.length > 20) return null;
  let chars = 0;
  const out = [];
  for(const m of messages){
    if(!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
    if(typeof m.content === 'string'){ chars += m.content.length; out.push({ role: m.role, content: m.content }); continue; }
    if(!Array.isArray(m.content)) return null;
    const blocks = [];
    for(const b of m.content){
      if(!b || b.type !== 'text' || typeof b.text !== 'string') return null; // images etc. need a personal key
      chars += b.text.length; blocks.push({ type: 'text', text: b.text });
    }
    out.push({ role: m.role, content: blocks });
  }
  return chars <= MAX_INPUT_CHARS ? out : null;
}
function cleanOutputConfig(oc){
  if(!oc || typeof oc !== 'object') return null;
  const f = oc.format;
  if(!f || f.type !== 'json_schema' || !f.schema || typeof f.schema !== 'object') return null;
  if(JSON.stringify(f.schema).length > 20000) return null;
  return { format: { type: 'json_schema', schema: f.schema } };
}

async function callUpstream(env, payload, fetchImpl){
  return fetchImpl(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
}

export async function handle(request, env, fetchImpl = fetch, now = Date.now()){
  const origin = allowedOrigin(request, env);
  if(request.method === 'OPTIONS') return new Response(null, { status: origin ? 204 : 403, headers: cors(origin) });
  if(!origin) return json(403, { message: 'Origin not allowed' }, null);
  if(request.method !== 'POST') return json(405, { message: 'POST only' }, origin);
  if(!env.ANTHROPIC_API_KEY || !env.PACE_RL) return json(502, { message: 'AI is not set up on the server yet' }, origin);

  const device = request.headers.get('x-pace-device') || '';
  if(!DEVICE_RE.test(device)) return json(400, { message: 'Missing device id' }, origin);

  let body;
  try { body = await request.json(); } catch(e){ return json(400, { message: 'Bad request' }, origin); }
  const messages = cleanMessages(body && body.messages);
  if(!messages) return json(400, { message: 'Only text messages up to ' + MAX_INPUT_CHARS + ' characters' }, origin);
  const maxTokens = Math.max(1, Math.min(MAX_OUT_TOKENS, Math.round(Number(body.max_tokens) || 1024)));
  const outputConfig = cleanOutputConfig(body.output_config);

  // Per-device and whole-app daily allowances (KV; a day is a UTC day here).
  const day = utcDay(now);
  const limit = Math.max(1, Number(env.DAILY_LIMIT) || 40);
  const globalLimit = Math.max(1, Number(env.GLOBAL_DAILY_LIMIT) || 2000);
  const devKey = 'rl:' + device + ':' + day, allKey = 'rl:all:' + day;
  const used = Number(await env.PACE_RL.get(devKey)) || 0;
  const usedAll = Number(await env.PACE_RL.get(allKey)) || 0;
  if(used >= limit || usedAll >= globalLimit) return json(429, { message: QUOTA_MSG }, origin);
  await env.PACE_RL.put(devKey, String(used + 1), { expirationTtl: 172800 });
  await env.PACE_RL.put(allKey, String(usedAll + 1), { expirationTtl: 172800 });

  const payload = { model: env.MODEL || 'claude-haiku-4-5-20251001', max_tokens: maxTokens, messages };
  if(outputConfig) payload.output_config = outputConfig;
  let up;
  try {
    up = await callUpstream(env, payload, fetchImpl);
    // If the schema request is ever rejected, answer as plain text instead (the app reads either).
    if(up.status === 400 && outputConfig){ delete payload.output_config; up = await callUpstream(env, payload, fetchImpl); }
  } catch(e){
    console.log('upstream fetch failed');
    return json(503, { message: 'The AI is busy right now — try again in a little while' }, origin);
  }
  if(!up.ok){
    console.log('upstream status ' + up.status); // status only, never content
    const busy = up.status === 429 || up.status === 529 || up.status >= 500;
    return json(busy ? 503 : 502, { message: busy ? 'The AI is busy right now — try again in a little while' : 'The AI proxy needs attention' }, origin);
  }
  let data;
  try { data = await up.json(); } catch(e){ return json(502, { message: 'Unreadable reply' }, origin); }
  data.remaining_today = Math.max(0, limit - (used + 1));
  return json(200, data, origin);
}

export default { fetch: (request, env) => handle(request, env) };
