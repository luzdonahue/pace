// Final-round review fixes: pure pieces (AI error mapping, JSON extraction, storage data check).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const L = await import('../../core-logic.js');
const S = await import('../../core-store.js');

/* ---------- H: AI error mapping ---------- */
const E = (type, message) => ({ type: 'error', error: { type, message } });
test('AI errors: only a schema/output_config 400 falls back to plain text', () => {
  const c = L.classifyAIError;
  assert.equal(c(400, E('invalid_request_error', 'output_config.format: json_schema is not supported for this model')).kind, 'schema');
  assert.equal(c(400, E('invalid_request_error', 'output_config: Extra inputs are not permitted')).kind, 'schema');
  assert.equal(c(400, E('invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.')).kind, 'billing');
  assert.equal(c(402, E('billing_error', 'payment required')).kind, 'billing');
  assert.equal(c(400, E('invalid_request_error', 'prompt is too long: 210000 tokens > 200000 maximum')).kind, 'toolong');
  assert.equal(c(413, E('request_too_large', 'Request exceeds the maximum allowed number of bytes.')).kind, 'toolong');
  assert.equal(c(401, E('authentication_error', 'invalid x-api-key')).kind, 'auth');
  assert.equal(c(403, E('permission_error', 'Your API key does not have permission to use the specified resource.')).kind, 'permission');
  assert.equal(c(403, null).kind, 'permission');
  assert.equal(c(400, E('invalid_request_error', 'messages: at least one message is required')).kind, 'rejected');
  assert.equal(c(400, 'not json at all').kind, 'rejected');
  assert.equal(c(404, E('not_found_error', 'model: x')).kind, 'rejected');
  for (const st of [429, 500, 503, 529]) { const r = c(st, E('overloaded_error', 'Overloaded')); assert.equal(r.kind, 'busy'); assert.equal(r.retry, true); }
  // the proxy's own replies use the same shape
  assert.equal(c(403, E('forbidden', 'This app is not allowed to use the Pace AI proxy.')).kind, 'permission');
  assert.equal(c(413, E('too_large', 'That dump is too long for one go.')).kind, 'toolong');
  assert.equal(c(503, E('unavailable', 'try later')).kind, 'busy');
  // nothing maps to "garbled"
  for (const st of [400, 401, 402, 403, 404, 413, 429, 500]) assert.notEqual(c(st, E('x', 'y')).kind, 'unusable');
});

/* ---------- I: JSON extraction ---------- */
test('extraction: a stray unbalanced bracket in prose before the JSON is skipped, with no false "cut off"', () => {
  for (const raw of [
    'I saw a "[" in your note (see [1) {"tasks":[{"title":"A"}]}',
    'Notes: [draft {"tasks":[{"title":"A"},{"title":"B"}]}',
    'Here is { a thought: {"tasks":[{"title":"A"}]}'
  ]) {
    const r = L.extractJsonItems(raw, ['tasks']);
    assert.equal(r.found, true, raw);
    assert.equal(r.truncated, false, 'no "missed the end" for: ' + raw);
    assert.equal(r.items[0].title, 'A');
  }
  // a reply that really is cut off still says so
  const cut = L.extractJsonItems('{"tasks":[{"title":"A"},{"title":"B"},{"tit', ['tasks']);
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.items.map(x => x.title), ['A', 'B']);
});
test('extraction: string items in a mixed array become titles', () => {
  const r = L.extractJsonItems('{"tasks":["call mum",{"title":"x"},null,5,"  "]}', ['tasks']);
  assert.deepEqual(r.items, [{ title: 'call mum' }, { title: 'x' }]);
  const r2 = L.extractJsonItems('["a","b"]', ['tasks']);
  assert.deepEqual(r2.items, [{ title: 'a' }, { title: 'b' }]);
});

/* ---------- D: what counts as real data ---------- */
test('storage: a not-onboarded default is not real data; anything onboarded or with tasks/check-ins is', () => {
  assert.equal(S.holdsRealData(JSON.stringify(S.DEFAULT_STATE)), false);
  assert.equal(S.holdsRealData(JSON.stringify({ ...S.DEFAULT_STATE, onboarded: true })), true);
  assert.equal(S.holdsRealData(JSON.stringify({ ...S.DEFAULT_STATE, tasks: [{ id: 'a' }] })), true);
  assert.equal(S.holdsRealData(JSON.stringify({ ...S.DEFAULT_STATE, checkins: [{ date: '2026-11-14' }] })), true);
  assert.equal(S.holdsRealData('{oops'), false);
  assert.equal(S.holdsRealData(null), false);
});
test('storage: nothing is written before init settles; held writes are reported', async () => {
  const a = S.storageAdapter;
  const before = localStorage.getItem('pace.state.v1');
  a._settled = false; a._held = false;
  a.write({ tasks: [], onboarded: false });
  assert.equal(localStorage.getItem('pace.state.v1'), before, 'not persisted');
  assert.equal(a.hadHeldWrites(), true);
  assert.equal(a.hadHeldWrites(), false);
  await a.init();              // no IndexedDB in Node: settles on localStorage alone
  assert.equal(a._settled, true);
  a.write({ tasks: [], onboarded: true });
  assert.equal(JSON.parse(localStorage.getItem('pace.state.v1')).onboarded, true);
});

/* ---------- J: the service worker caches the two font hosts, nothing else cross-origin ---------- */
test('service worker: Google Fonts are cached; other cross-origin requests are left alone; cache name bumped', async () => {
  const fs = await import('node:fs'); const vm = await import('node:vm'); const path = await import('node:path');
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../sw.js'), 'utf8');
  assert.match(src, /var CACHE = 'pace-v26'/);
  assert.match(src, /'\.\/core-match\.js'/, 'the new module is cached for offline use');
  const handlers = {};
  const sandbox = { self: { location: { origin: 'https://pace.example' }, addEventListener: (t, f) => { handlers[t] = f; } }, URL, caches: { match: () => Promise.resolve(undefined), open: () => Promise.resolve({ put(){} }) }, fetch: () => Promise.resolve({ ok: true, clone(){ return this; } }), clients: {} };
  vm.runInNewContext(src, sandbox);
  const handled = url => { let r = false; handlers.fetch({ request: { method: 'GET', url }, respondWith(){ r = true; } }); return r; };
  assert.equal(handled('https://fonts.googleapis.com/css2?family=DM+Sans'), true);
  assert.equal(handled('https://fonts.gstatic.com/s/dmsans/v1/x.woff2'), true);
  assert.equal(handled('https://pace.example/ui-today.js'), true);
  assert.equal(handled('https://api.anthropic.com/v1/messages'), false);
  assert.equal(handled('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/transformers.min.js'), false);
  assert.equal(handled('https://huggingface.co/onnx-community/whisper-base.en/resolve/main/config.json'), false);
  assert.equal(handled('https://evil.fonts.gstatic.com.example/x'), false);
  assert.equal(handled('http://fonts.gstatic.com/x.woff2'), false);
});
