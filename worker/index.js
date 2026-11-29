/* Pace managed AI proxy (Cloudflare Worker).
   Holds the Anthropic key as a secret so nobody pastes one into the app.
   Contract with adapter-ai.js (_proxyCall):
     POST {messages, max_tokens, output_config}  header x-pace-device: <8–64 [A-Za-z0-9-]>
       messages      exactly one user message, text only
       output_config one of the two JSON schemas the app uses (dump sort, breakdown)
     200 → upstream Messages API JSON + {remaining_today}
     4xx/5xx → {error:{type, message}, message}
       400 bad_request · 403 forbidden · 413 too_large · 429 quota · 503 unavailable/busy
   What really protects the key's bill: the per-IP limit (CF-Connecting-IP, set by
   Cloudflare) and the whole-app daily limit, both counted atomically in one Durable
   Object; and the narrow request shape, which makes this useless as a general model
   endpoint. The Origin header and the device id are chosen by the client: the origin
   check only stops other web pages using it from a browser, and the per-device limit
   only shares the allowance fairly between honest devices.
   Only successful upstream calls are counted, so the app's single retry after a
   failure is not charged twice. If the counters cannot be read or written, the
   proxy fails closed (503) rather than calling the model uncounted.
   Privacy: prompt text is never logged — only status codes. */

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_INPUT_CHARS = 40000;
const MAX_OUT_TOKENS = 4096;
const PENDING_MS = 120000; // a reservation not settled within this long stops counting
const QUOTA_MSG = "You've used today's AI sorting — it resets tomorrow. Simple sorting still works.";
const BUSY_MSG = 'The AI is busy right now — try again in a little while';
const DOWN_MSG = "Pace's AI help is resting for a moment — simple sorting still works. Try again in a little while.";
// Fixed system prompt: the app's own instructions travel in the user message, and the
// reply is forced into one of the two schemas below.
const SYSTEM = "You are the sorting helper inside Pace, a gentle task app. Follow the instructions in the user's message to turn their notes into tasks or steps, and answer only with JSON in the required shape.";

/* The two schemas the app sends (keep in step with dumpSchema / BREAKDOWN_SCHEMA in
   core-logic.js; a unit test checks they match). The dump schema's category list is
   the user's own order of the seven known categories. */
const CATEGORIES = ['health','selfcare','creative','work','admin','home','social'];
function dumpSchema(cats){
  return dumpSchemaVersion(cats, true);
}
/* The previous dump schema (before same_as). Cached copies of older app versions still
   send it, so the Worker accepts both while they age out. Deploy the Worker before the
   app (see README). */
function previousDumpSchema(cats){ return dumpSchemaVersion(cats, false); }
function dumpSchemaVersion(cats, withSameAs){
  const s = {
    type:'object', additionalProperties:false, required:['tasks'],
    properties:{ tasks:{ type:'array', items:{
      type:'object', additionalProperties:false,
      required:['title','why','category','priority','energy','capacity','confidence','source_text','same_as'],
      properties:{
        title:{type:'string'},
        why:{type:'string'},
        category:{type:'string', enum:cats},
        priority:{type:'integer', enum:[1,2,3,4,5]},
        energy:{type:'string', enum:['body','mind','both']},
        capacity:{type:'string', enum:['low','med','high']},
        confidence:{type:'number'},
        source_text:{type:'string'},
        same_as:{anyOf:[{type:'string'},{type:'null'}]}
      }
    }}}
  };
  if(!withSameAs){
    const it = s.properties.tasks.items;
    delete it.properties.same_as;
    it.required = it.required.filter(k => k !== 'same_as');
  }
  return s;
}
const BREAKDOWN_SCHEMA = {
  type:'object', additionalProperties:false, required:['steps'],
  properties:{ steps:{ type:'array', items:{
    type:'object', additionalProperties:false, required:['title','energy','capacity'],
    properties:{
      title:{type:'string'},
      energy:{type:'string', enum:['body','mind','both']},
      capacity:{type:'string', enum:['low','med','high']}
    }
  }}}
};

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
function fail(status, type, message, origin){ return json(status, { error: { type, message }, message }, origin); }
function utcDay(now){ return new Date(now).toISOString().slice(0, 10); }

/* Exactly one user message, text only. Returns {messages, chars} or null. */
function cleanMessages(messages){
  if(!Array.isArray(messages) || messages.length !== 1) return null;
  const m = messages[0];
  if(!m || m.role !== 'user') return null;
  let text;
  if(typeof m.content === 'string') text = m.content;
  else if(Array.isArray(m.content) && m.content.length === 1 && m.content[0] && m.content[0].type === 'text' && typeof m.content[0].text === 'string') text = m.content[0].text;
  else return null; // images, several blocks, tool use… need a personal key
  if(!text.trim()) return null;
  return { messages: [{ role: 'user', content: text }], chars: text.length };
}
/* Only the known schemas pass (breakdown; dump, current or previous); the Worker forwards its own copy, never the client's. */
function cleanOutputConfig(oc){
  const f = oc && typeof oc === 'object' ? oc.format : null;
  if(!f || f.type !== 'json_schema' || !f.schema || typeof f.schema !== 'object') return null;
  const given = JSON.stringify(f.schema);
  if(given === JSON.stringify(BREAKDOWN_SCHEMA)) return { format: { type: 'json_schema', schema: BREAKDOWN_SCHEMA } };
  let cats;
  try { cats = f.schema.properties.tasks.items.properties.category.enum; } catch(e){ return null; }
  if(!Array.isArray(cats) || !cats.length || cats.length > CATEGORIES.length) return null;
  if(new Set(cats).size !== cats.length || !cats.every(c => CATEGORIES.includes(c))) return null;
  for(const mine of [dumpSchema(cats.slice()), previousDumpSchema(cats.slice())]){
    if(given === JSON.stringify(mine)) return { format: { type: 'json_schema', schema: mine } };
  }
  return null;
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

/* ---- Counters: one Durable Object holds every daily counter ----
   A Durable Object runs one request at a time per object; on top of that every
   operation here runs through a queue, so check-and-reserve can never interleave.
   reserve: for each {key, limit}, used + pending < limit → hold one pending slot.
   commit:  the upstream call succeeded → used + 1, pending slot released.
   release: it failed → just release the pending slot. */
export class PaceLimiter {
  constructor(state, env){
    this.state = state;
    this.pending = new Map(); // token → {keys, at}
    this.queue = Promise.resolve();
    this.day = null;
  }
  run(fn){ const p = this.queue.then(fn, fn); this.queue = p.catch(() => {}); return p; }
  pendingFor(key, now){
    let n = 0;
    for(const [tok, p] of this.pending){
      if(now - p.at > PENDING_MS){ this.pending.delete(tok); continue; }
      if(p.keys.includes(key)) n++;
    }
    return n;
  }
  async dropOldDays(day){
    if(this.day === day) return;
    const all = await this.state.storage.list();
    const old = [...all.keys()].filter(k => !k.endsWith(':' + day));
    if(old.length) await this.state.storage.delete(old);
    this.day = day;
  }
  async fetch(request){
    let op;
    try { op = await request.json(); } catch(e){ return new Response('bad', { status: 400 }); }
    const now = Number(op.now) || Date.now();
    return this.run(async () => {
      if(op.action === 'reserve'){
        await this.dropOldDays(op.day);
        const keys = op.checks.map(c => c.key);
        const got = await this.state.storage.get(keys);
        const left = [];
        for(const c of op.checks){
          const used = Number(got.get(c.key)) || 0;
          const room = c.limit - used - this.pendingFor(c.key, now);
          if(room <= 0) return Response.json({ ok: false });
          left.push(room - 1);
        }
        const token = crypto.randomUUID();
        this.pending.set(token, { keys, at: now });
        return Response.json({ ok: true, token, remaining: left });
      }
      if(op.action === 'commit' || op.action === 'release'){
        const p = this.pending.get(op.token);
        this.pending.delete(op.token);
        if(op.action === 'commit'){
          const keys = (p && p.keys) || op.keys || [];
          const got = await this.state.storage.get(keys);
          const upd = {};
          for(const k of keys) upd[k] = (Number(got.get(k)) || 0) + 1;
          await this.state.storage.put(upd);
        }
        return Response.json({ ok: true });
      }
      return new Response('bad', { status: 400 });
    });
  }
}

async function limiter(env, body){
  const ns = env.PACE_LIMITER;
  const stub = ns.get(ns.idFromName('pace-daily-limits'));
  const r = await stub.fetch('https://limiter/', { method: 'POST', body: JSON.stringify(body) });
  if(!r.ok) throw new Error('limiter ' + r.status);
  return r.json();
}

export async function handle(request, env, fetchImpl = fetch, now = Date.now()){
  const origin = allowedOrigin(request, env);
  if(request.method === 'OPTIONS') return new Response(null, { status: origin ? 204 : 403, headers: cors(origin) });
  if(!origin) return fail(403, 'forbidden', 'This app is not allowed to use the Pace AI proxy.', null);
  if(request.method !== 'POST') return fail(405, 'bad_request', 'POST only', origin);
  if(!env.ANTHROPIC_API_KEY || !env.PACE_LIMITER) return fail(503, 'unavailable', DOWN_MSG, origin);

  const device = request.headers.get('x-pace-device') || '';
  if(!DEVICE_RE.test(device)) return fail(400, 'bad_request', 'Missing device id', origin);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';

  let raw;
  try { raw = await request.text(); } catch(e){ return fail(400, 'bad_request', 'Bad request', origin); }
  if(raw.length > MAX_INPUT_CHARS * 2 + 30000) return fail(413, 'too_large', "That's more than the AI can take in one go — try it in smaller pieces.", origin);
  let body;
  try { body = JSON.parse(raw); } catch(e){ return fail(400, 'bad_request', 'Bad request', origin); }
  const cleaned = cleanMessages(body && body.messages);
  if(!cleaned) return fail(400, 'bad_request', 'Only one text message is accepted', origin);
  if(cleaned.chars > MAX_INPUT_CHARS) return fail(413, 'too_large', "That's more than the AI can take in one go — try it in smaller pieces.", origin);
  const outputConfig = cleanOutputConfig(body.output_config);
  if(!outputConfig) return fail(400, 'bad_request', 'Unsupported request shape', origin);
  const maxTokens = Math.max(1, Math.min(MAX_OUT_TOKENS, Math.round(Number(body.max_tokens) || 1024)));

  // Daily allowances (a day is a UTC day here): this device, this IP, the whole app.
  const day = utcDay(now);
  const limit = Math.max(1, Number(env.DAILY_LIMIT) || 40);
  const ipLimit = Math.max(1, Number(env.IP_DAILY_LIMIT) || 120);
  const globalLimit = Math.max(1, Number(env.GLOBAL_DAILY_LIMIT) || 2000);
  const checks = [
    { key: 'dev:' + device + ':' + day, limit },
    { key: 'ip:' + ip + ':' + day, limit: ipLimit },
    { key: 'all:' + day, limit: globalLimit }
  ];
  let held;
  try { held = await limiter(env, { action: 'reserve', day, checks, now }); }
  catch(e){ console.log('limiter unavailable'); return fail(503, 'unavailable', DOWN_MSG, origin); }
  if(!held || !held.ok) return fail(429, 'quota', QUOTA_MSG, origin);
  const settle = async ok => {
    try { await limiter(env, { action: ok ? 'commit' : 'release', token: held.token, keys: checks.map(c => c.key), now }); return true; }
    catch(e){ console.log('limiter unavailable'); return false; }
  };

  const payload = { model: env.MODEL || 'claude-haiku-4-5-20251001', max_tokens: maxTokens, system: SYSTEM, messages: cleaned.messages, output_config: outputConfig };
  let up;
  try { up = await callUpstream(env, payload, fetchImpl); }
  catch(e){
    console.log('upstream fetch failed');
    await settle(false);
    return fail(503, 'busy', BUSY_MSG, origin);
  }
  if(!up.ok){
    console.log('upstream status ' + up.status); // status only, never content
    await settle(false);
    const busy = up.status === 429 || up.status === 529 || up.status >= 500;
    return busy ? fail(503, 'busy', BUSY_MSG, origin) : fail(503, 'unavailable', DOWN_MSG, origin);
  }
  let data;
  try { data = await up.json(); }
  catch(e){ await settle(false); return fail(503, 'busy', BUSY_MSG, origin); }
  // Count it. If the count cannot be written, still answer: this call already happened.
  await settle(true);
  data.remaining_today = Math.max(0, Math.min(held.remaining[0], held.remaining[1]));
  return json(200, data, origin);
}

export { dumpSchema, previousDumpSchema, BREAKDOWN_SCHEMA };
export default { fetch: (request, env) => handle(request, env) };
