// Integration QA: the four fixed areas (parsing, voice, states, ranking) working together,
// tested the way the owner uses the app, on a phone-sized viewport.
// Run: node tests/e2e/integration.mjs            (all sections)
//      ONLY=journey,voice node tests/e2e/integration.mjs   (some sections)
//      SHOTS=1 ...  also writes screenshots to ../pace-qa-shots/ (deviceScaleFactor 2)
// Real speech, the real voice model and real AI replies cannot run here: speech recognition is a
// scriptable fake, the voice library is routed to a fake module, and the AI API is mocked.
process.env.TZ = 'America/Los_Angeles'; // node and the browser agree on the local day
import fs from 'node:fs'; import path from 'node:path';
import { serve, launch, makeState as makeStateReal, makeTask, mockAnthropic, ROOT } from '../helpers.mjs';

const TZ = 'America/Los_Angeles';
const T0 = '2026-11-14T10:00:00-08:00';          // a Saturday morning in Los Angeles
const DAY = '2026-11-14', NEXT = '2026-11-15', PREV = '2026-11-13';
// Fixtures must use this suite's pinned day, not the real calendar day (the real date made
// "checked in today" fall on another day and the app rightly asked for a check-in).
const makeState = (over = {}, opts) => makeStateReal(Object.assign({ lastCheckinDate: DAY, lastActiveDate: DAY }, over), opts);
const PHONE = { width: 390, height: 844 };
const SHOTS = process.env.SHOTS ? path.resolve(ROOT, '..', 'pace-qa-shots') : null;
if(SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);

let failures = 0, passes = 0;
function check(cond, msg){ if(cond){ passes++; console.log('  ok   ' + msg); } else { failures++; console.log('  FAIL ' + msg); } }
function eq(a, b, msg){ const A = JSON.stringify(a), B = JSON.stringify(b); check(A === B, msg + (A === B ? '' : `  (got ${A}, want ${B})`)); }

/* ---------- harness ---------- */
async function open(browser, url, { state = null, ls = {}, time = T0, viewport = PHONE, shots = false, clock = true } = {}){
  const ctx = await browser.newContext({ viewport, timezoneId: TZ, deviceScaleFactor: shots && SHOTS ? 2 : 1, permissions: ['microphone'], acceptDownloads: true, hasTouch: false });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push('console: ' + m.text()); });
  const seed = Object.assign({}, ls); if(state) seed['pace.state.v1'] = JSON.stringify(state);
  await page.addInitScript(seed => {
    if(!localStorage.getItem('__seeded')){ for(const k in seed) localStorage.setItem(k, seed[k]); localStorage.setItem('__seeded', '1'); }
    window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
    window.__toasts = []; new MutationObserver(() => { const t = document.getElementById('global-toast'); if(t && t.classList.contains('is-shown')){ const x = t.textContent.trim(); if(window.__toasts.at(-1) !== x) window.__toasts.push(x); } }).observe(document, { subtree: true, attributes: true, childList: true });
    window.__paceAIRetryMs = 20;
  }, seed);
  if(clock) await page.clock.install({ time: new Date(time) });
  await page.goto(url);
  await ready(page);
  const csp = () => page.evaluate(() => window.__csp);
  return { ctx, page, errors, csp, toasts: () => page.evaluate(() => window.__toasts) };
}
/* Poll an async page condition (waitForFunction does not wait on a returned promise). */
async function until(page, fn, arg, ms = 10000){
  const end = Date.now() + ms;
  while(Date.now() < end){ if(await page.evaluate(fn, arg)) return true; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('condition not met in time: ' + fn.toString().slice(0, 80));
}
const ready = page => page.waitForFunction(() => window.Pace && document.querySelector('[data-screen].active'), null, { timeout: 8000 });
/* Tap a tab in the tab bar the person can see (each screen has its own copy). */
const clickTab = (page, name) => page.click(`[data-screen].active .tabbar [data-tab="${name}"]`);
const screen = page => page.evaluate(() => document.querySelector('[data-screen].active')?.dataset.screen);
const S = page => page.evaluate(() => JSON.parse(JSON.stringify(window.Pace.store.get())));
const shot = async (page, name) => { if(process.env.DBG) console.log('       [#app scrollTop at '+name+': '+await page.evaluate(()=>document.getElementById('app').scrollTop)+']'); if(SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
async function noErrors(app, label){
  const c = await app.csp();
  // the browser logs every mocked HTTP error / offline request itself; those are expected
  app.errors = app.errors.filter(e => !/Failed to load resource/.test(e));
  check(app.errors.length === 0 && c.length === 0, label + ': no page errors, console errors or CSP violations' + (app.errors.length || c.length ? ': ' + app.errors.concat(c).join(' | ') : ''));
}

/* What the app's own ranking says for the current state (the same module the screens use). */
const ranked = page => page.evaluate(async () => {
  const r = await import('./core-rank.js'); const d = await import('./core-dates.js');
  const s = window.Pace.store.get();
  return r.rankTasks(s.tasks, r.buildRankCtx(s, d.localDateStr())).map(t => t.name);
});
const scores = page => page.evaluate(async () => {
  const r = await import('./core-rank.js'); const d = await import('./core-dates.js');
  const s = window.Pace.store.get(); const ctx = r.buildRankCtx(s, d.localDateStr());
  return s.tasks.map(t => r.scoreTask(t, ctx).score);
});
const nameOf = (page, ids) => page.evaluate(ids => ids.map(id => (window.Pace.store.get().tasks.find(t => t.id === id) || {}).name), ids);
async function mosaic(page){
  await page.evaluate(() => { const s = window.Pace.store.get(); s.prefs.todayView = 'mosaic'; window.Pace.showScreen('today'); window.Pace.renderToday(); });
  const ids = await page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile, #today-backlog-tiles .bk2-tile')].filter(e => e.getClientRects().length).map(e => e.dataset.taskId));
  return nameOf(page, ids);
}
const tiles = page => page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile')].map(e => {
  const t = window.Pace.store.get().tasks.find(x => x.id === e.dataset.taskId);
  return { name: t.name, priority: t.priority, size: [...e.classList].find(c => c.startsWith('s-')) };
}));
async function listView(page){
  await page.evaluate(() => { const s = window.Pace.store.get(); s.prefs.todayView = 'list'; window.Pace.showScreen('today'); window.Pace.renderToday(); });
  const ids = await page.evaluate(() => [...document.querySelectorAll('#today-list-view .tl-row')].map(e => e.dataset.taskId));
  const names = await nameOf(page, ids);
  await page.evaluate(() => { window.Pace.store.get().prefs.todayView = 'mosaic'; window.Pace.renderToday(); });
  return names;
}
/* The swipe-sort queue, read card by card. "skip" counts a punt, so callers read it last. */
async function sortQueue(page){
  await clickTab(page, 'sort');
  const seen = [];
  for(let i = 0; i < 80; i++){
    const n = await page.evaluate(() => { const c = document.querySelector('#sort-stage .sort-card.front .sc-name'); return c ? c.textContent : null; });
    if(!n) break; seen.push(n); await page.click('#sort-skip');
  }
  await page.evaluate(() => window.Pace.showScreen('today'));
  return seen;
}
const byBands = (names, prioOf) => [1, 2, 3, 4, 5].flatMap(p => names.filter(n => prioOf[n] === p));
const SIZE = { 1: 's-hero', 2: 's-lg', 3: 's-md', 4: 's-sm', 5: 's-mini' };

async function setSlider(page, key, val){
  const b = await page.locator(`[data-slider="${key}"] .ci-slider`).boundingBox();
  await page.mouse.click(b.x + b.width * val / 10, b.y + b.height / 2);
}
async function checkIn(page, { energy, pain, focus, mood = 5 }){
  await setSlider(page, 'energy', energy); await setSlider(page, 'pain', pain);
  await setSlider(page, 'focus', focus); await setSlider(page, 'mood', mood);
  await page.click('#ci-continue');
}
async function dumpAndSort(page, text){
  if(await screen(page) !== 'dump') await page.evaluate(() => window.Pace.showScreen('dump'));
  await page.evaluate(() => { window.__toasts.length = 0; });
  await page.fill('#dump-textarea', text);
  await page.click('#dump-sort-btn');
  await page.waitForFunction(() => !document.getElementById('dump-sort-btn').disabled &&
    (document.getElementById('sort-sheet').classList.contains('open') || window.__toasts.length), null, { timeout: 8000 });
  const open = await page.evaluate(() => document.getElementById('sort-sheet').classList.contains('open'));
  if(open) await page.waitForTimeout(400);
  return open;
}
async function confirmSheet(page){
  await page.waitForTimeout(400); // let the sheet finish sliding up (a click mid-slide makes Playwright scroll the frame)
  await page.click('#ss-confirm-btn');
  await page.waitForFunction(() => !document.getElementById('ss-step-3').classList.contains('hidden'), null, { timeout: 5000 });
  await page.click('#ss-go-today');
}
const aiTask = (title, category, priority, energy, capacity, why = '', confidence = 0.9) => ({ title, why, category, priority, energy, capacity, confidence, source_text: title.toLowerCase() });

/* ---------- the realistic dump used throughout ---------- */
const SPOKEN = "okay so um I really need to call the pharmacy about my refill cause I'm almost out and pick up the dry cleaning " +
  "and the electricity bill is due tomorrow so pay that and I should deep clean the kitchen it's a disaster " +
  "and maybe at some point look into a budgeting app and text mum back";
const REPLY = [
  aiTask('Call the pharmacy about the refill', 'health', 1, 'mind', 'low', 'Almost out of meds'),
  aiTask('Pick up the dry cleaning', 'admin', 3, 'body', 'low'),
  aiTask('Pay the electricity bill', 'admin', 2, 'mind', 'low', 'Due tomorrow'),
  aiTask('Deep clean the kitchen', 'home', 3, 'body', 'high', "It's a disaster"),
  aiTask('Look into a budgeting app', 'admin', 4, 'mind', 'med'),
  aiTask('Text mum back', 'social', 3, 'mind', 'low')
];
// Low energy, loud pain, clear head; main challenge = body. Hand-worked from the design:
// lighter + kinder-to-the-body first inside each priority band, never more than one band.
const REPLY_ORDER = ['Call the pharmacy about the refill', 'Pay the electricity bill', 'Text mum back', 'Pick up the dry cleaning', 'Deep clean the kitchen', 'Look into a budgeting app'];

const sections = {};

/* 1. The whole first-run journey with AI on */
sections.journey = async (browser, url) => {
  console.log('== journey: first run → onboarding → low-energy check-in → AI dump → sort sheet → Today');
  const app = await open(browser, url, { ls: { 'pace.apikey': 'sk-test' }, shots: true });
  const { page } = app;
  eq(await screen(page), 'onboarding-welcome', 'first run opens onboarding');
  await page.click('#ob-begin');
  await page.click('#ob-options .opt[data-val="body"]');
  await page.click('#ob-next');
  await page.fill('#ob-name-input', 'Luz'); await page.click('#ob2-next');
  await page.click('#ob3-next'); await page.click('#ob4-finish');
  eq(await screen(page), 'checkin', 'onboarding ends at the check-in');
  eq((await S(page)).profile.limitFactor, 'body', 'main challenge saved');
  await checkIn(page, { energy: 2, pain: 8, focus: 6, mood: 4 });
  eq(await screen(page), 'dump', 'check-in continues to the dump');
  const ci = (await S(page)).checkins.at(-1);
  eq([ci.date, ci.capacity], [DAY, 'low'], 'check-in saved for the local day as low capacity');

  const bodies = await mockAnthropic(page, () => ({ text: JSON.stringify({ tasks: REPLY }) }));
  check(await dumpAndSort(page, SPOKEN), 'sort sheet opens');
  eq(await page.$$eval('#ss-list-1 .ss-name', els => els.map(e => e.textContent)), REPLY.map(t => t.title), 'sheet lists the model tasks in spoken order');
  check(/sorted with AI/.test(await page.textContent('#ss-sub-1')), 'sheet says it was sorted with AI');
  const prompt = bodies[0].messages[0].content;
  check(prompt.slice(prompt.lastIndexOf('<dump>')).includes(SPOKEN), 'the spoken text is sent inside the dump delimiters');
  check(!/TODAY'S FOCUS/.test(prompt), 'no focus line when no focus was picked');
  await shot(page, 'sort-sheet-after-ai-parse');
  await confirmSheet(page);
  eq(await screen(page), 'today', 'confirm lands on Today');

  const st = await S(page);
  for(const r of REPLY){
    const t = st.tasks.find(x => x.name === r.title);
    check(t && t.priority === r.priority && t.energy === r.energy && t.capacity === r.capacity && t.category === r.category && t.why === r.why && t.status === 'today',
      'stored weights match the reply: ' + r.title + (t ? '' : ' (missing)'));
  }
  const m = await mosaic(page);
  eq(m, REPLY_ORDER, 'Today order on a low-energy, high-pain day');
  eq(m, await ranked(page), 'Today order is what rankTasks gives for this check-in');
  const tl = await tiles(page);
  eq(tl.length, 2, 'low day: two tiles, the rest on the plate below');
  check(tl.every(t => t.size === SIZE[t.priority]), 'tile size follows priority: ' + tl.map(t => t.name + ':' + t.size).join(', '));
  eq((await page.textContent('#strip-rank-note')).trim(), 'Low-energy day — lighter things first.', 'strip says why');
  await shot(page, 'today-low-energy-day');
  const prioOf = Object.fromEntries(REPLY.map(r => [r.title, r.priority]));
  const lv = await listView(page);
  eq(lv, byBands(REPLY_ORDER, prioOf), 'list view: priority bands, same order inside each band');
  if(SHOTS){ await page.evaluate(() => { window.Pace.store.get().prefs.todayView = 'list'; window.Pace.renderToday(); }); await shot(page, 'today-list-view'); await page.evaluate(() => { window.Pace.store.get().prefs.todayView = 'mosaic'; window.Pace.renderToday(); }); }
  eq(await sortQueue(page), REPLY_ORDER, 'swipe-sort screen offers the same order');
  await page.reload(); await ready(page);
  eq(await mosaic(page), REPLY_ORDER, 'same order after reload');
  await noErrors(app, 'journey');
  await app.ctx.close();
};

/* 2. The same dump with AI off: the offline parser + inferWeights supply the weights */
sections.offline = async (browser, url) => {
  console.log('== journey, AI off: offline parser + inferWeights');
  const st = makeState({ profile: { name: 'L', intention: '', limitFactor: 'body' }, lastCheckinDate: PREV, lastActiveDate: PREV });
  const app = await open(browser, url, { state: st });
  const { page } = app;
  eq(await screen(page), 'checkin', 'new day asks for a check-in');
  await checkIn(page, { energy: 2, pain: 8, focus: 6 });
  check(await dumpAndSort(page, SPOKEN), 'simple sort opens the sheet');
  check(/simple sort/.test(await page.textContent('#ss-sub-1')), 'sheet says simple sort');
  await confirmSheet(page);
  const tasks = (await S(page)).tasks;
  console.log('       offline tasks: ' + tasks.map(t => `${t.name} [p${t.priority} ${t.energy} ${t.capacity}]`).join(' | '));
  check(tasks.length >= 5, 'speech without punctuation becomes several tasks, not one');
  check(tasks.every(t => [1, 2, 3, 4, 5].includes(t.priority) && ['body', 'mind', 'both'].includes(t.energy) && ['low', 'med', 'high'].includes(t.capacity)), 'every task has valid weights');
  check(new Set(tasks.map(t => t.priority)).size > 1, 'not every task gets the same priority');
  const ph = tasks.find(t => /pharmacy/i.test(t.name));
  check(ph && ph.priority <= 2, '"I really need to call the pharmacy" is weighted as important (got p' + (ph && ph.priority) + ')');
  check(!tasks.some(t => /^deep$/i.test(t.name)), '"deep clean the kitchen" is not split into "Deep" + "Clean the kitchen"');
  const k = tasks.find(t => /kitchen/i.test(t.name));
  check(k && k.capacity === 'high' && k.priority <= 3 && !/some point|maybe/i.test(k.name), 'kitchen: high effort, not marked "someday" by the next sentence (got ' + JSON.stringify(k && [k.name, k.priority, k.capacity]) + ')');
  const b = tasks.find(t => /budget/i.test(t.name));
  check(b && b.priority >= 4, '"maybe at some point look into a budgeting app" is low priority (got p' + (b && b.priority) + ')');
  eq(await mosaic(page), await ranked(page), 'Today order is what rankTasks gives');
  eq(await sortQueue(page), await ranked(page), 'sort queue agrees');
  await noErrors(app, 'offline journey');
  await app.ctx.close();
};

/* 3. Each way the AI can fail still ends with weighted tasks on Today */
sections.aifail = async (browser, url) => {
  console.log('== AI failure modes end in weighted tasks on Today');
  const JSON_OK = JSON.stringify({ tasks: REPLY.slice(0, 3) });
  const modes = [
    { name: 'overloaded twice (529)', reply: () => ({ status: 529 }), sheet: 'simple', toast: /busy/ },
    { name: 'server error then ok (one retry)', seq: [{ status: 500 }, { text: JSON_OK }], sheet: 'ai', toast: null },
    { name: 'key rejected (401)', reply: () => ({ status: 401 }), sheet: 'simple', toast: /key/ },
    { name: 'network down', abort: true, sheet: 'simple', toast: /reach/ },
    { name: 'prose around the JSON', reply: () => ({ text: 'Sure! Here are your tasks:\n```json\n' + JSON_OK + '\n```\nHope that helps.' }), sheet: 'ai', toast: null },
    { name: 'thinking block first', reply: () => ({ blocks: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: JSON_OK }] }), sheet: 'ai', toast: null },
    { name: 'cut off at max_tokens', reply: () => ({ text: JSON_OK.slice(0, JSON_OK.lastIndexOf('{"title"') + 30), stop_reason: 'max_tokens' }), sheet: 'ai', toast: /long one/ },
    { name: 'refusal', reply: () => ({ text: '', stop_reason: 'refusal' }), sheet: 'simple', toast: /couldn't sort/ },
    { name: 'garbage', reply: () => ({ text: 'I am not sure what you mean' }), sheet: 'simple', toast: /garbled/ },
    { name: 'schema rejected (400) then plain text', seq: [{ status: 400, error: { type: 'invalid_request_error', message: 'output_config.format: json_schema is not supported' } }, { text: JSON_OK }], sheet: 'ai', toast: null },
    { name: 'out of credit (400)', reply: () => ({ status: 400, error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), sheet: 'simple', toast: /out of credit/, calls: 1 },
    { name: 'prompt too long (400)', reply: () => ({ status: 400, error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } }), sheet: 'simple', toast: /more than the AI can take/, calls: 1 },
    { name: 'key not permitted (403)', reply: () => ({ status: 403, error: { type: 'permission_error', message: 'not allowed' } }), sheet: 'simple', toast: /didn't allow/, calls: 1 },
    { name: 'some other 400', reply: () => ({ status: 400, error: { type: 'invalid_request_error', message: 'messages.0: bad' } }), sheet: 'simple', toast: /turned that request down/, calls: 1 }
  ];
  for(const md of modes){
    const app = await open(browser, url, { state: makeState({ checkins: [{ date: DAY, energy: 3, pain: 6, focus: 5, mood: 5, capacity: 'low', focusCategory: null }] }), ls: { 'pace.apikey': 'sk-test' } });
    const { page } = app;
    let n = 0, bodies = [];
    if(md.abort) await page.route('https://api.anthropic.com/**', r => r.abort('internetdisconnected'));
    else bodies = await mockAnthropic(page, () => md.seq ? md.seq[Math.min(n++, md.seq.length - 1)] : md.reply());
    const opened = await dumpAndSort(page, SPOKEN);
    const sub = opened ? await page.textContent('#ss-sub-1') : '';
    check(opened && (md.sheet === 'ai' ? /sorted with AI/ : /simple sort/).test(sub), md.name + ': sheet opens (' + sub + ')');
    const t = (await app.toasts()).join(' / ');
    check(md.toast ? md.toast.test(t) : !/simple|garbled|busy|reach/i.test(t), md.name + ': honest toast (' + t + ')');
    if(md.toast) check(!/garbled/.test(t) || /garbage/.test(md.name), md.name + ': not called garbled');
    if(md.calls) eq(bodies.length, md.calls, md.name + ': no plain-text retry');
    if(opened){
      await confirmSheet(page);
      const tasks = (await S(page)).tasks;
      check(tasks.length > 0 && tasks.every(x => [1, 2, 3, 4, 5].includes(x.priority) && ['body', 'mind', 'both'].includes(x.energy) && ['low', 'med', 'high'].includes(x.capacity)), md.name + ': tasks on Today carry valid weights');
      if(md.sheet === 'ai') check(tasks.some(x => x.name === REPLY[0].title && x.priority === 1), md.name + ': model weights kept');
      eq(await mosaic(page), await ranked(page), md.name + ': Today follows rankTasks');
    }
    await noErrors(app, md.name);
    await app.ctx.close();
  }
};

/* 4. Tasks that weigh the same keep the order they were said in */
sections.order = async (browser, url) => {
  console.log('== equal weights keep the spoken order');
  const names = ['Text mum back', 'Text dad back', 'Text Sam back', 'Text Jo back', 'Text Al back', 'Text Kim back'];
  {
    const app = await open(browser, url, { state: makeState(), ls: { 'pace.apikey': 'sk-test' } });
    await mockAnthropic(app.page, () => ({ text: JSON.stringify({ tasks: names.map(n => aiTask(n, 'social', 3, 'mind', 'low')) }) }));
    await dumpAndSort(app.page, names.join(' ').toLowerCase());
    await confirmSheet(app.page);
    eq(await mosaic(app.page), names, 'AI: six equal tasks appear in the order they were said');
    eq(await listView(app.page), names, 'AI: list view too');
    await app.ctx.close();
  }
  {
    const app = await open(browser, url, { state: makeState() });
    await dumpAndSort(app.page, names.join('. ') + '.');
    await confirmSheet(app.page);
    eq(await mosaic(app.page), names, 'offline: six equal tasks appear in the order they were said');
    await app.ctx.close();
  }
};

/* 5. Voice into the same journey */
const FAKE_REC = () => {
  window.__recs = [];
  class FakeRec {
    constructor(){ window.__recs.push(this); }
    start(){ setTimeout(() => this.onaudiostart && this.onaudiostart(), 0); }
    stop(){ setTimeout(() => this.onend && this.onend(), 10); }
    abort(){ setTimeout(() => { this.onerror && this.onerror({ error: 'aborted' }); this.onend && this.onend(); }, 10); }
  }
  window.SpeechRecognition = window.webkitSpeechRecognition = FakeRec;
  const cur = () => window.__recs[window.__recs.length - 1];
  window.__say = list => { const r = cur(); const results = list.map(([t, f]) => { const x = [{ transcript: t, confidence: .9 }]; x.isFinal = f; return x; }); r.onresult && r.onresult({ resultIndex: results.length - 1, results }); };
  window.__browserEnds = () => { const r = cur(); r.onend && r.onend(); };
};
const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/transformers.min.js';
const fakeLib = (mode, text) => `export const env = {};
export async function pipeline(task, model, opts){
  if(opts && opts.progress_callback) opts.progress_callback({status:'progress', loaded:50, total:100});
  ${mode === 'fail' ? "throw new Error('model files unavailable');" : ''}
  return async () => ({ text: ${JSON.stringify(text)} });
}`;
sections.voice = async (browser, url) => {
  console.log('== basic voice: long unpunctuated dump → sort → Today');
  const runs = [
    // [interim..., final] per browser run; the browser ends runs on its own
    ['so I need to', 'so I need to call the pharmacy about my refill'],
    ['and pick up', 'and pick up the dry cleaning and the electricity bill is due tomorrow so pay that'],
    ['I should deep', "I should deep clean the kitchen it's a disaster"],
    ['and maybe at some point look into a budgeting app and text mum back']
  ];
  for(const ai of [false, true]){
    const app = await open(browser, url, { state: makeState({ checkins: [{ date: DAY, energy: 2, pain: 8, focus: 6, mood: 4, capacity: 'low', focusCategory: null }], profile: { name: 'L', intention: '', limitFactor: 'body' } }), ls: ai ? { 'pace.apikey': 'sk-test' } : {}, shots: true });
    const { page } = app;
    const bodies = ai ? await mockAnthropic(page, () => ({ text: JSON.stringify({ tasks: REPLY }) })) : null;
    await page.evaluate(FAKE_REC);
    await page.evaluate(() => window.Pace.showScreen('dump'));
    await page.click('#dump-mic');
    await page.waitForTimeout(30);
    if(!ai) await shot(page, 'voice-basic-listening');
    for(let i = 0; i < runs.length; i++){
      const run = runs[i];
      for(let k = 0; k < run.length - 1; k++) await page.evaluate(t => window.__say([[t, false]]), run[k]);
      await page.evaluate(t => window.__say([[t, true]]), run.at(-1));
      if(i < runs.length - 1){ await page.evaluate(() => window.__browserEnds()); await page.waitForTimeout(20); }
    }
    await page.click('#dump-mic'); // stop
    await page.waitForFunction(() => !window._isMicListening());
    const box = await page.inputValue('#dump-textarea');
    eq(box.replace(/\s+/g, ' ').toLowerCase(), runs.map(r => r.at(-1)).join(' ').toLowerCase(), (ai ? 'AI' : 'offline') + ': every spoken word is in the box, once, in order');
    await page.click('#dump-sort-btn');
    await page.waitForFunction(() => document.getElementById('sort-sheet').classList.contains('open'));
    await confirmSheet(page);
    const tasks = (await S(page)).tasks;
    console.log('       voice ' + (ai ? 'AI' : 'offline') + ' tasks: ' + tasks.map(t => `${t.name} [p${t.priority} ${t.energy} ${t.capacity}]`).join(' | '));
    check(tasks.length >= 5 && tasks.every(t => t.name.length < 80), (ai ? 'AI' : 'offline') + ': several short tasks, not one giant one');
    check(tasks.some(t => /pharmacy/i.test(t.name)) && tasks.some(t => /mum/i.test(t.name)) && tasks.some(t => /kitchen/i.test(t.name)), (ai ? 'AI' : 'offline') + ': the spoken actions are there');
    if(ai){
      eq(tasks.map(t => [t.name, t.priority, t.energy, t.capacity]), REPLY.map(r => [r.title, r.priority, r.energy, r.capacity]), 'AI: weights from the reply');
      check(bodies[0].messages[0].content.includes('call the pharmacy about my refill and pick up the dry cleaning'), 'AI: the transcript reaches the model');
      eq(await mosaic(page), REPLY_ORDER, 'AI: Today order matches the typed journey');
    } else {
      check(new Set(tasks.map(t => t.priority)).size > 1, 'offline: weights differ between tasks');
      eq(await mosaic(page), await ranked(page), 'offline: Today follows rankTasks');
    }
    await noErrors(app, 'basic voice ' + (ai ? 'AI' : 'offline'));
    await app.ctx.close();
  }

  console.log('== HQ voice (stubbed worker result) → sort → Today');
  {
    const app = await open(browser, url, { state: makeState({ checkins: [{ date: DAY, energy: 2, pain: 8, focus: 6, mood: 4, capacity: 'low', focusCategory: null }] }), ls: { 'pace.whisper': '1', 'pace.apikey': 'sk-test' }, shots: true });
    const { page, ctx } = app;
    const H = { 'access-control-allow-origin': '*' };
    let mode = 'fail';
    await ctx.route(LIB, r => r.fulfill({ status: 200, headers: H, contentType: 'text/javascript', body: fakeLib(mode, SPOKEN) }));
    await mockAnthropic(page, () => ({ text: JSON.stringify({ tasks: REPLY }) }));
    await page.evaluate(() => window.Pace.showScreen('dump'));
    await page.click('#dump-mic');
    await page.waitForTimeout(600);
    await shot(page, 'voice-hq-recording');
    await page.click('#dump-mic');
    await page.waitForFunction(() => document.getElementById('dump-voice-note'), null, { timeout: 15000 });
    check(/kept/.test(await page.textContent('#dump-voice-note')), 'model fails to load: recording kept with a retry');
    await shot(page, 'voice-hq-recording-kept');
    mode = 'ok';
    await page.evaluate(() => { /* a fresh worker picks up the fixed library */ });
    await page.click('#dump-voice-retry');
    await page.waitForFunction(() => document.getElementById('dump-textarea').value.length > 20, null, { timeout: 15000 }).catch(() => {});
    const box = await page.inputValue('#dump-textarea');
    if(box.trim() !== SPOKEN){
      // the worker caches the failed library import; a second retry after a reload is what a person would do
      console.log('       (retry in the same worker returned: ' + JSON.stringify(box) + ')');
    }
    check(box.includes('call the pharmacy'), 'retry transcribes the kept recording into the box');
    await page.click('#dump-sort-btn');
    await page.waitForFunction(() => document.getElementById('sort-sheet').classList.contains('open'));
    await confirmSheet(page);
    eq(await mosaic(page), REPLY_ORDER, 'HQ voice: same Today order as typing');
    await noErrors(app, 'HQ voice');
    await app.ctx.close();
  }
};

/* 6. Seams between areas */
const SEED = () => [
  makeTask('Pay the electricity bill', { id: 'bill', priority: 2, energy: 'mind', capacity: 'low', category: 'admin', createdAt: '2026-11-01T01:00:00.000Z' }),
  makeTask('Call the pharmacy', { id: 'pharm', priority: 1, energy: 'mind', capacity: 'low', category: 'health', createdAt: '2026-11-01T02:00:00.000Z' }),
  makeTask('Water the plants', { id: 'water', priority: 3, energy: 'body', capacity: 'low', category: 'home', createdAt: '2026-11-01T03:00:00.000Z' }),
  makeTask('Sort out car insurance', { id: 'ins', priority: 2, energy: 'mind', capacity: 'high', category: 'admin', createdAt: '2026-11-01T04:00:00.000Z' }),
  makeTask('Deep clean the bathroom', { id: 'bath', priority: 3, energy: 'body', capacity: 'high', category: 'home', createdAt: '2026-11-01T05:00:00.000Z' }),
  makeTask('Write a poem', { id: 'poem', priority: 4, energy: 'mind', capacity: 'med', category: 'creative', createdAt: '2026-11-01T06:00:00.000Z' })
];
const LOW_CI = (date = DAY, over = {}) => ({ date, energy: 2, pain: 8, focus: 6, mood: 4, capacity: 'low', focusCategory: null, ...over });

sections.nottoday = async (browser, url) => {
  console.log('== "not today" across every view, and back the next local day');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }), time: '2026-11-14T21:00:00-08:00' });
  const { page } = app;
  await page.evaluate(() => window.Pace.openDrawer('bill'));
  await page.click('#dr-not-today');
  const st = await S(page);
  eq(st.tasks.find(t => t.id === 'bill').notTodayUntil, NEXT, 'paused until tomorrow (local day; 05:00 UTC already)');
  check(!(await mosaic(page)).includes('Pay the electricity bill'), 'not in the mosaic or the plate');
  check(!(await listView(page)).includes('Pay the electricity bill'), 'not in the list view');
  eq(await page.textContent('#today-open-count'), '5 open', 'open count leaves it out');
  check(!(await ranked(page)).includes('Pay the electricity bill'), 'not ranked');
  // the merge-on-repeat prompt still finds it
  await dumpAndSort(page, 'pay the electricity bill');
  await page.click('#ss-confirm-btn');
  await page.waitForFunction(() => document.getElementById('merge-modal').style.display === 'block');
  console.log('       merge prompt: ' + (await page.textContent('#merge-msg')));
  check(true, 'merge prompt appears for a dumped task similar to a paused one');
  await page.click('#merge-btn-cancel');
  await page.waitForFunction(() => !document.getElementById('ss-step-3').classList.contains('hidden'));
  eq(await page.inputValue('#dump-textarea'), 'Pay the electricity bill', 'cancel keeps the words in the dump box');
  eq((await S(page)).tasks.filter(t => /electricity/.test(t.name)).length, 1, 'cancel adds nothing');
  await page.click('#ss-go-today');
  check(!(await sortQueue(page)).includes('Pay the electricity bill'), 'not in the swipe-sort queue');
  // next local day (after midnight in LA): back on the plate, ranked like any other
  await page.clock.setSystemTime(new Date('2026-11-15T07:30:00-08:00'));
  await page.reload(); await ready(page);
  eq(await screen(page), 'checkin', 'new day: check-in first');
  await page.click('#ci-skip');
  check((await mosaic(page)).includes('Pay the electricity bill'), 'back the next day');
  check(!('notTodayUntil' in (await S(page)).tasks.find(t => t.id === 'bill')), 'pause cleared by the day rollover');
  eq(await page.textContent('#today-open-count'), '6 open', 'and counted again');
  await noErrors(app, 'not today');
  await app.ctx.close();

  console.log('== merge with a paused task');
  const b = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  await b.page.evaluate(() => window.Pace.openDrawer('water'));
  await b.page.click('#dr-not-today');
  await dumpAndSort(b.page, 'water the plants');
  await b.page.click('#ss-confirm-btn');
  await b.page.waitForFunction(() => document.getElementById('merge-modal').style.display === 'block');
  await b.page.click('#merge-btn-merge');
  await b.page.waitForFunction(() => !document.getElementById('ss-step-3').classList.contains('hidden'));
  const w = (await S(b.page)).tasks.filter(t => /plants/.test(t.name));
  check(w.length === 1 && !w[0].notTodayUntil && w[0].priority === 2 && w[0].repeatCount === 2, 'merge: one task, pause ended, one step more urgent, counted twice');
  await b.page.click('#ss-go-today');
  check((await mosaic(b.page)).includes('Water the plants'), 'merged task is visible again');
  await noErrors(b, 'merge paused');
  await b.ctx.close();
};

sections.breakdown = async (browser, url) => {
  console.log('== breakdown steps inherit weights and keep their order');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  const bodies = await mockAnthropic(page, () => ({ text: JSON.stringify({ steps: [
    { title: 'Find the current policy email', energy: 'mind', capacity: 'low' },
    { title: 'Note the renewal date', energy: 'mind', capacity: 'low' },
    { title: 'Write the renewal date on the calendar', energy: 'mind', capacity: 'low' },
    { title: 'Open one comparison site', energy: 'mind', capacity: 'low' },
    { title: 'Save the cheapest quote', energy: 'mind', capacity: 'low' }
  ] }) }));
  await page.evaluate(() => window.Pace.openDrawer('ins'));
  await page.click('#dr-breakdown-btn');
  await page.waitForFunction(() => document.getElementById('bd-ai-hint'), null, { timeout: 5000 });
  eq(await page.evaluate(() => document.querySelector('.bd-gran-btn.on').dataset.steps), '5', 'low day: five smaller steps by default');
  check(/low-energy day/.test(bodies[0].messages[0].content), 'the model is told today is a low day');
  await page.click('#bd-confirm');
  const st = await S(page);
  const steps = st.tasks.filter(t => t.notes.some(n => /step of: Sort out car insurance/.test(n)));
  eq(steps.length, 5, 'parent swapped for five steps');
  check(!st.tasks.some(t => t.id === 'ins'), 'parent gone');
  check(steps.every(s => s.priority === 2 && s.category === 'admin' && s.energy === 'mind' && s.capacity === 'low' && s.status === 'today'), 'steps inherit priority + category, carry their own effort');
  const order = await ranked(page);
  const stepNames = order.filter(n => steps.some(s => s.name === n));
  eq(stepNames, ['Find the current policy email', 'Note the renewal date', 'Write the renewal date on the calendar', 'Open one comparison site', 'Save the cheapest quote'], 'equal-weight steps rank in step order');
  eq(await mosaic(page), order, 'Today shows that order');
  eq(await listView(page), byBands(order, Object.fromEntries(st.tasks.map(t => [t.name, t.priority]))), 'list view shows that order');

  console.log('== typed breakdown steps (no AI)');
  await page.unroute('https://api.anthropic.com/**');
  await page.evaluate(() => localStorage.removeItem('pace.apikey'));
  await page.evaluate(() => window.Pace.openDrawer('bath'));
  await page.click('#dr-breakdown-btn');
  const inputs = page.locator('#bd-inputs .bd-input');
  const typed = ['Spray the shower', 'Wipe the sink', 'Mop the floor'];
  for(let i = 0; i < typed.length; i++) await inputs.nth(i).fill(typed[i]);
  for(let i = typed.length; i < await inputs.count(); i++) await inputs.nth(i).fill('');
  await page.click('#bd-confirm');
  const st2 = await S(page);
  const ts2 = typed.map(n => st2.tasks.find(t => t.name === n));
  check(ts2.every(t => t && t.priority === 3 && t.category === 'home'), 'typed steps inherit priority and category');
  console.log('       typed step weights: ' + ts2.map(t => t && `${t.name}:${t.energy}/${t.capacity}`).join(', '));
  check(ts2.every(t => t && t.energy === 'body'), 'typed steps of a body task are body tasks (not a flat "both")');
  eq((await ranked(page)).filter(n => typed.includes(n)), typed, 'typed steps keep their order');
  await noErrors(app, 'breakdown');
  await app.ctx.close();
};

sections.morning = async (browser, url) => {
  console.log('== the morning after, before checking in');
  const st = makeState({ tasks: SEED(), lastCheckinDate: PREV, lastActiveDate: PREV, checkins: [LOW_CI(PREV, { energy: 1, pain: 9, focus: 2, focusCategory: 'health' })] });
  const app = await open(browser, url, { state: st, ls: { 'pace.apikey': 'sk-test' }, time: '2026-11-14T07:30:00-08:00' });
  const { page } = app;
  eq(await screen(page), 'checkin', 'asks for a check-in');
  await page.click('#ci-skip');
  check(!(await page.isVisible('#strip-rank-note')), 'ranking ignores yesterday (no "low-energy day" line)');
  const strip = await page.evaluate(() => ['strip-energy', 'strip-pain', 'strip-focus', 'strip-cap-note'].map(i => document.getElementById(i).textContent).join(' | '));
  const nTiles = (await tiles(page)).length;
  console.log(`       strip shows: ${strip}; ${nTiles} tiles`);
  const bodies = await mockAnthropic(page, b => ({ text: b.max_tokens === 1024 ? JSON.stringify({ steps: [{ title: 'Open the email', energy: 'mind', capacity: 'low' }] }) : JSON.stringify({ tasks: [aiTask('Book the dentist', 'health', 3, 'mind', 'low')] }) }));
  await dumpAndSort(page, 'book the dentist');
  const prompt = bodies[0].messages[0].content;
  check(!/TODAY'S FOCUS/.test(prompt), "yesterday's focus category is not sent as today's focus");
  await page.click('#ss-cancel-btn');
  await page.evaluate(() => window.Pace.openDrawer('ins'));
  await page.click('#dr-breakdown-btn');
  await page.waitForFunction(() => document.getElementById('bd-ai-hint') || document.getElementById('bd-ai-status'), null, { timeout: 5000 });
  eq(await page.evaluate(() => document.querySelector('.bd-gran-btn.on').dataset.steps), '3', "breakdown size does not follow yesterday's low day");
  check(!/low-energy day/.test(bodies.at(-1).messages[0].content), "the model is not told it is a low day from yesterday's check-in");
  await page.click('#bd-back'); await page.click('#dr-close'); await page.waitForTimeout(350);
  // and once she checks in, today's check-in drives everything
  await page.evaluate(() => window.Pace.showScreen('checkin'));
  await checkIn(page, { energy: 8, pain: 2, focus: 8 });
  await page.evaluate(() => window.Pace.showScreen('today'));
  eq(await page.textContent('#strip-energy'), '8', 'strip shows today after checking in');
  eq(await mosaic(page), await ranked(page), 'Today follows rankTasks');
  await noErrors(app, 'morning after');
  await app.ctx.close();
};

sections.midnight = async (browser, url) => {
  console.log('== check-in late at night in Los Angeles, then past local midnight');
  // the bathroom was added before the plants: with no check-in it comes first; on a low day the plants do
  const tasks = SEED().map(t => t.id === 'bath' ? { ...t, createdAt: '2026-10-01T00:00:00.000Z' } : t);
  const app = await open(browser, url, { state: makeState({ tasks, lastCheckinDate: PREV, lastActiveDate: DAY }), time: '2026-11-14T23:20:00-08:00' });
  const { page } = app;
  eq(await screen(page), 'checkin', 'late check-in asked (no check-in yet today)');
  await checkIn(page, { energy: 2, pain: 8, focus: 6 });
  await page.evaluate(() => window.Pace.showScreen('today'));
  eq((await S(page)).checkins.at(-1).date, DAY, 'dated the local day, not the UTC one (' + NEXT + ')');
  check(await page.isVisible('#strip-rank-note'), 'low-day ranking applies tonight');
  const tonight = await mosaic(page);
  eq(tonight, await ranked(page), 'tonight: Today follows rankTasks');
  await page.clock.setSystemTime(new Date('2026-11-15T00:30:00-08:00'));
  await page.evaluate(() => window.Pace.checkNewDay());
  eq(await screen(page), 'checkin', 'after local midnight: a new day asks for a check-in');
  await page.click('#ci-skip');
  check(!(await page.isVisible('#strip-rank-note')), "yesterday's check-in no longer shapes the order");
  const after = await mosaic(page);
  eq(after, await ranked(page), 'after midnight: Today follows rankTasks');
  check(JSON.stringify(after) !== JSON.stringify(tonight), 'and the order changed back (' + tonight.join(',') + ' → ' + after.join(',') + ')');
  await noErrors(app, 'midnight');
  await app.ctx.close();
};

sections.backup = async (browser, url) => {
  console.log('== export → import → same Today order');
  const app = await open(browser, url, { state: makeState({ tasks: SEED().concat([makeTask('Old idea', { id: 'sd', status: 'someday' })]), checkins: [LOW_CI()] }) });
  const { page } = app;
  // a manual move in the list view and a "not today" pause, so the backup has to carry both
  await page.evaluate(() => { window.Pace.store.get().prefs.todayView = 'list'; window.Pace.showScreen('today'); window.Pace.renderToday(); });
  await page.click('#today-list-view .tl-row[data-task-id="bath"] [data-dir="up"]');
  await page.evaluate(() => window.Pace.openDrawer('poem'));
  await page.click('#dr-not-today');
  const before = await mosaic(page); const beforeList = await listView(page);
  await clickTab(page, 'categories');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-data-btn')]);
  const file = await dl.path();
  // wipe, then import
  await page.evaluate(() => { const s = window.Pace.store.get(); s.tasks = []; s.prefs.todayView = 'mosaic'; window.Pace.store.save(); });
  page.once('dialog', d => d.accept());
  await page.setInputFiles('#import-data-file', file);
  await page.waitForFunction(() => /Imported/.test(document.getElementById('data-msg').textContent));
  eq(await mosaic(page), before, 'mosaic order identical after import');
  eq(await listView(page), beforeList, 'list order identical after import');
  const st = await S(page);
  eq(st.tasks.find(t => t.id === 'sd').status, 'someday', 'someday task stays someday');
  eq(st.tasks.find(t => t.id === 'poem').notTodayUntil, NEXT, 'pause survives');
  await noErrors(app, 'backup');
  await app.ctx.close();
};

sections.flare = async (browser, url) => {
  console.log('== flare mode with not-today, breakdown, list and sort');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await page.evaluate(() => window.Pace.showScreen('today'));
  await page.click('#today-flare-btn');
  const m = await mosaic(page);
  eq(m, await ranked(page), 'flare: Today follows rankTasks');
  check(m.length === 3 && m.every(n => ['Call the pharmacy', 'Pay the electricity bill', 'Sort out car insurance'].includes(n)), 'flare: only priority 1–2 tasks (' + m.join(', ') + ')');
  eq(await page.textContent('#today-open-count'), '3 open', 'flare: open count matches what is shown');
  await page.evaluate(() => window.Pace.openDrawer('pharm'));
  await page.click('#dr-not-today');
  eq(await mosaic(page), ['Pay the electricity bill', 'Sort out car insurance'], 'flare + not today');
  await page.evaluate(() => window.Pace.openDrawer('ins'));
  await page.click('#dr-breakdown-btn');
  const inputs = page.locator('#bd-inputs .bd-input');
  await inputs.nth(0).fill('Find the policy email'); await inputs.nth(1).fill('Call the insurer');
  for(let i = 2; i < await inputs.count(); i++) await inputs.nth(i).fill('');
  await page.click('#bd-confirm');
  const m2 = await mosaic(page);
  check(m2.includes('Find the policy email') && m2.includes('Call the insurer'), 'flare: steps of a p2 task stay visible');
  eq(await listView(page), m2, 'flare: list view agrees');
  eq(await sortQueue(page), m2, 'flare: sort queue agrees');
  await page.click('#today-flare-btn');
  eq((await mosaic(page)).length, 6, 'flare off: everything back except the paused task');
  await noErrors(app, 'flare');
  await app.ctx.close();
};

/* 7. Every screen and button, phone viewport, console + CSP watched */
sections.walk = async (browser, url) => {
  console.log('== walk every screen and control');
  const app = await open(browser, url, { state: makeState({ tasks: SEED().concat([makeTask('Someday trip', { id: 'trip', status: 'someday' })]), checkins: [LOW_CI(DAY, { energy: 5, pain: 4, focus: 5, capacity: 'med' })], profile: { name: 'Luz', intention: '' } }), ls: { 'pace.apikey': 'sk-test' }, shots: true });
  const { page } = app;
  await mockAnthropic(page, b => {
    const c = b.messages[0].content;
    if(Array.isArray(c)) return { text: 'buy oat milk\ncall the vet' };      // photo note
    if(b.max_tokens === 1024) return { text: JSON.stringify({ steps: [{ title: 'Open the bill', energy: 'mind', capacity: 'low' }, { title: 'Pay it online', energy: 'mind', capacity: 'low' }, { title: 'File the receipt', energy: 'body', capacity: 'low' }] }) };
    return { text: JSON.stringify({ tasks: [aiTask('Buy oat milk', 'home', 3, 'body', 'low'), aiTask('Call the vet', 'home', 2, 'mind', 'low')] }) };
  });
  const tab = async name => { await page.click(`[data-screen].active .tabbar [data-tab="${name}"]`); eq(await screen(page), name, 'tab ' + name + ' opens'); };
  await tab('today');
  // first tile: its title must be readable and tappable, and the timer pill must not cover it
  const first = await page.evaluate(() => {
    const t = document.querySelector('#today-tiles .tile'); const ttl = t.querySelector('.ttl').getBoundingClientRect();
    const hit = document.elementFromPoint(ttl.left + 8, ttl.top + ttl.height / 2);
    return { size: [...t.classList].find(c => c.startsWith('s-')), hitTitle: !!(hit && hit.closest('.ttl')) };
  });
  check(first.hitTitle, 'first tile (' + first.size + '): its title is not covered by the timer pill');
  await page.click('#today-tiles .tile .ttl >> nth=0');
  check(await page.evaluate(() => document.getElementById('drawer').classList.contains('open')), 'tapping the first tile title opens it');
  await page.click('#dr-close'); await page.waitForTimeout(350);
  // timer pill on the first tile
  await page.click('#today-tiles .tile-timer-pill');
  check(await page.evaluate(() => window.PaceTimer.state() && window.PaceTimer.state().running), 'timer pill starts the timer');
  await page.click('#today-tiles .tile-timer-pill');
  check(await page.evaluate(() => window.PaceTimer.state().paused), 'second tap pauses');
  await page.evaluate(() => window.PaceTimer.stop());
  // every tile shows its own name
  const blind = await page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile')].filter(t => { const r = t.querySelector('.ttl').getBoundingClientRect(), o = t.getBoundingClientRect(); return r.height < 6 || r.bottom <= o.top + 2 || r.top >= o.bottom - 2; }).map(t => t.className));
  eq(blind, [], 'no tile hides its name');
  // drawer: pills, emotion flow, notes, timer, not today, done
  await page.evaluate(() => window.Pace.openDrawer('water'));
  await page.click('#drawer .prio-seg[data-p="2"]');
  await page.click('#drawer [data-energy="mind"]');
  await page.click('#drawer [data-cap="med"]');
  await page.click('#drawer [data-type] >> nth=0');
  await page.fill('#dr-why', 'they look sad');
  await page.fill('#dr-note-input', 'use the blue can'); await page.press('#dr-note-input', 'Enter');
  const w = (await S(page)).tasks.find(t => t.id === 'water');
  check(w.priority === 2 && w.energy === 'mind' && w.capacity === 'med' && w.types.length === 1 && w.why === 'they look sad' && w.notes.includes('use the blue can'), 'drawer edits are saved');
  await page.click('#dr-timer-10');
  check(/Running/.test(await page.textContent('#dr-timer-status')), 'drawer timer runs');
  await page.evaluate(() => window.PaceTimer.stop());
  await page.click('#emo-bar-btn');
  await page.click('.emo-btn[data-emo="Overwhelm"]');
  check(/Overwhelm/.test(await page.textContent('#resp-head')), 'emotion flow shows the response');
  await page.click('#resp-open-anyway');
  await page.click('#emo-bar-btn'); await page.click('.emo-btn[data-emo="Dread"]'); await page.click('#resp-a1');
  check(await page.isVisible('#emo-bar-btn'), 'response actions return to the drawer');
  await page.click('#emo-bar-btn'); await page.click('.emo-btn[data-emo="Fear"]'); await page.click('#resp-not-today');
  check((await S(page)).tasks.find(t => t.id === 'water').notTodayUntil === NEXT, 'emotion "not today" pauses the task');
  await page.evaluate(() => window.Pace.openDrawer('bill'));
  await page.click('#dr-breakdown-btn');
  await page.waitForFunction(() => document.getElementById('bd-ai-hint'));
  await page.click('.bd-gran-btn[data-steps="5"]');
  await page.click('#bd-add-more');
  await page.click('#bd-back');
  await page.click('#dr-done');
  await page.waitForTimeout(400);
  eq((await S(page)).tasks.find(t => t.id === 'bill').status, 'done', 'done from the drawer');
  // view toggle, list arrows, flare, dump button, weekly, profile chip
  await page.click('#today-view-toggle');
  check(await page.isVisible('#today-list-view'), 'list view toggle');
  await page.click('#today-list-view .tl-row >> nth=1 >> [data-dir="up"]');
  await page.click('#today-view-toggle');
  await page.click('#today-flare-btn'); await page.click('#today-flare-btn');
  await page.click('#today-weekly-btn'); eq(await screen(page), 'weekly', 'Weekly opens');
  await page.click('#wk-prev'); await page.click('#wk-next'); await page.click('#wk-mg-prev'); await page.click('#wk-mg-next');
  await page.click('#wk-mg-grid .wk-mg-sq.today-sq');
  check(/done|rest/.test(await page.textContent('#wk-mg-note')), 'month square shows a note');
  await page.click('#wk-save-wins');
  check((await S(page)).wins.length === 1, 'save to wins');
  await shot(page, 'weekly');
  await page.click('#wk-view-proof'); eq(await screen(page), 'proof', 'Proof opens');
  eq(await page.evaluate(() => document.querySelector('#proof-stats .proof-stat:last-child .pn').textContent), '1', 'streak counts today');
  await shot(page, 'proof');
  await page.click('#proof-back-btn'); await page.click('#wk-back-btn');
  await page.click('#today-profile-chip'); eq(await screen(page), 'categories', 'profile chip opens Settings');
  // dump: photo note, AI sort, edit weights, confirm
  await page.click('#today-tiles >> xpath=ancestor::*[@data-screen]').catch(() => {});
  await page.evaluate(() => window.Pace.showScreen('today'));
  await page.click('#today-dump-btn'); eq(await screen(page), 'dump', 'Dump opens');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.click('#dump-camera').catch(() => {});
  await page.setInputFiles('#photo-input', { name: 'note.png', mimeType: 'image/png', buffer: png });
  await page.waitForFunction(() => document.getElementById('dump-textarea').value || window.__toasts.some(t => /photo|note/i.test(t)), null, { timeout: 5000 }).catch(() => {});
  eq(await page.inputValue('#dump-textarea'), 'buy oat milk\ncall the vet', 'photo note: the read text lands in the dump box');
  await page.click('#dump-sort-btn');
  await page.waitForFunction(() => document.getElementById('sort-sheet').classList.contains('open'));
  await page.click('#ss-edit-btn');
  await page.click('#ss-edit-list .ss-erow >> nth=0 >> .w[data-w="urgent"]');
  await page.click('#ss-back-btn'); await page.click('#ss-edit-btn');
  await page.click('#ss-save-btn');
  await page.waitForFunction(() => !document.getElementById('ss-step-3').classList.contains('hidden'));
  eq((await S(page)).tasks.find(t => t.name === 'Buy oat milk').priority, 1, 'edited weight saved through "save"');
  await page.click('#ss-go-today');
  // quick add on an empty Today
  await page.evaluate(() => { const s = window.Pace.store.get(); s.tasks.forEach(t => { if(t.status === 'today') t.status = 'someday'; }); window.Pace.store.save(); window.Pace.renderToday(); });
  await page.fill('#empty-quick-add', 'refill my meds asap'); await page.press('#empty-quick-add', 'Enter');
  const q = (await S(page)).tasks.find(t => t.name === 'refill my meds asap');
  check(q && q.priority === 1 && q.category === 'health', 'quick add infers weights');
  await clickTab(page, 'today');
  // sort screen: do now, skip, let go, swipes
  await page.evaluate(() => { const s = window.Pace.store.get(); s.tasks.forEach(t => { if(t.status === 'someday' && t.id !== 'trip') t.status = 'today'; }); window.Pace.store.save(); });
  await tab('sort');
  await shot(page, 'sort-screen');
  await page.click('#sort-do-now'); await page.click('#sort-skip'); await page.click('#sort-letgo');
  const card = await page.locator('#sort-stage .sort-card.front').boundingBox();
  const swipe = async (dx, dy) => { const c = await page.locator('#sort-stage .sort-card.front').boundingBox(); if(!c) return; await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2); await page.mouse.down(); await page.mouse.move(c.x + c.width / 2 + dx, c.y + c.height / 2 + dy, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(450); };
  check(!!card, 'sort card shown');
  await swipe(150, 0); await swipe(-150, 0); await swipe(0, 150);
  await swipe(0, -150);
  check(await page.evaluate(() => document.getElementById('drawer').classList.contains('open')), 'swipe up opens the drawer');
  await page.click('#dr-close'); await page.waitForTimeout(350);
  // someday: clouds, bring back, let go
  await tab('someday');
  await shot(page, 'someday');
  await page.click('.cloud[data-task-id="trip"]', { force: true }); // clouds drift forever, so never "stable"
  await page.click('.cloud-pop .pop-label', { force: true });
  eq((await S(page)).tasks.find(t => t.id === 'trip').status, 'today', 'bring back from Someday');
  // goals: empty state → add → expand → break into today
  await tab('goals');
  await page.click('#goals-add-open');
  await page.fill('#goals-new-name', 'Feel at home'); await page.fill('#goals-new-why', 'calm space');
  await page.click('#goals-new-save');
  await page.click('.goal-row >> nth=0');
  await page.click('.goal-break-btn >> nth=0');
  await page.waitForTimeout(100);
  check((await S(page)).tasks.some(t => t.name === 'First step for: Feel at home'), 'goal → task on Today');
  await shot(page, 'goals');
  // settings: every toggle and button
  await tab('categories');
  await page.click('#cat-tree [data-cat-dn="health"]');
  eq((await S(page)).categories[1], 'health', 'category arrow moves it');
  await page.click('#tog-flare'); await page.click('#tog-flare');
  await page.click('#tog-reminders'); check(await page.isVisible('#reminder-time-row'), 'reminders toggle shows the time row'); await page.click('#tog-reminders');
  await page.click('#step-up'); await page.click('#step-down');
  const hap0 = await page.evaluate(() => localStorage.getItem('pace.haptics'));
  await page.click('#haptics-toggle');
  check(await page.evaluate(() => localStorage.getItem('pace.haptics')) !== hap0, 'haptics toggle changes the setting');
  await page.click('#haptics-toggle');
  await page.click('#whisper-toggle');
  eq(await page.evaluate(() => localStorage.getItem('pace.whisper')), '1', 'HQ voice toggle turns it on');
  await page.click('#whisper-toggle');
  await page.fill('#ai-key-input', ''); await page.press('#ai-key-input', 'Tab');
  check(/AI off/.test(await page.textContent('#ai-key-status')), 'clearing the key turns AI off');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-data-btn')]);
  check(/pace-backup-2026-11-14\.json/.test(dl.suggestedFilename()), 'export downloads a dated backup');
  await page.click('#load-sample-btn');
  check(/Sample/.test(await page.textContent('#data-msg')), 'load sample data');
  await page.click('#sett-wins-link'); eq(await screen(page), 'weekly', 'wins link');
  await page.click('#wk-back-btn'); await tab('categories');
  await page.click('#sett-done-btn'); eq(await screen(page), 'today', 'Settings done');
  await shot(page, 'today-after-walk');
  await noErrors(app, 'walk');
  await app.ctx.close();

  console.log('== onboarding back/skip buttons and the check-in focus pills');
  const b = await open(browser, url, {});
  await b.page.click('#ob-begin'); await b.page.click('#ob-back'); await b.page.click('#ob-begin');
  await b.page.click('#ob-skip'); await b.page.click('#ob2-back'); await b.page.click('#ob-skip');
  await b.page.click('#ob2-skip'); await b.page.click('#ob-cat-grid .ob-cat-pill >> nth=2'); await b.page.click('#ob3-back'); await b.page.click('#ob2-skip');
  await b.page.click('#ob3-skip'); await b.page.click('#ob-task-opts .ob-task-card >> nth=0'); await b.page.click('#ob4-back'); await b.page.click('#ob3-skip');
  await b.page.click('#ob4-skip');
  eq(await screen(b.page), 'checkin', 'skipping through onboarding reaches the check-in');
  await b.page.click('.ci-fpill[data-fc="home"]');
  await b.page.click('#ci-continue');
  eq((await S(b.page)).checkins.at(-1).focusCategory, 'home', 'focus pill saved with the check-in');
  await b.page.click('#empty-open-dump').catch(() => {});
  await noErrors(b, 'onboarding walk');
  await b.ctx.close();
};

/* 7b. Tile layout now that the first tile keeps its own size */
sections.tiles = async (browser, url) => {
  console.log('== the first tile at every size: title readable and tappable, timer reachable');
  for(const p of [1, 2, 3, 4, 5]){
    const ts = [makeTask('Pick up the dry cleaning from the shop', { id: 'first', priority: p, energy: 'body', capacity: 'low', createdAt: '2026-11-01T00:00:00.000Z' }),
      makeTask('Second thing', { id: 'two', priority: 5, createdAt: '2026-11-02T00:00:00.000Z' }), makeTask('Third thing', { id: 'three', priority: 5, createdAt: '2026-11-03T00:00:00.000Z' })];
    const a = await open(browser, url, { state: makeState({ tasks: ts, checkins: [LOW_CI(DAY, { energy: 5, pain: 4, focus: 5, capacity: 'med' })] }), shots: true });
    const { page } = a;
    await page.evaluate(() => window.Pace.showScreen('today'));
    const info = await page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile')].map(t => {
      const o = t.getBoundingClientRect(), ttl = t.querySelector('.ttl'), r = ttl.getBoundingClientRect();
      // sample the rendered text itself (each line box), not the block around it
      const rg = document.createRange(); rg.selectNodeContents(ttl);
      const pts = [];
      for(const lr of rg.getClientRects()){
        if(lr.bottom > Math.min(r.bottom, o.bottom) + 1 || lr.width < 2) continue; // clamped-away lines
        const y = lr.top + lr.height / 2;
        for(const fx of [0.05, 0.5, 0.95]) pts.push([lr.left + lr.width * fx, y]);
      }
      const covered = pts.some(([x, y]) => { const h = document.elementFromPoint(x, y); return !(h && (h === ttl || ttl.contains(h))); });
      const shown = r.height >= 8 && r.top >= o.top - 1 && r.top + 8 <= o.bottom && r.width >= 20;
      return { id: t.dataset.taskId, size: [...t.classList].find(c => c.startsWith('s-')), covered, shown, pill: !!t.querySelector('.tile-timer-pill') };
    }));
    const f = info[0];
    check(f.shown && !f.covered, `p${p} first tile (${f.size}): name visible and not covered by the timer pill`);
    check(info.every(t => t.shown), `p${p}: every tile shows its name (${info.filter(t => !t.shown).map(t => t.size).join(',') || 'all'})`);
    await page.click('#today-tiles .tile .ttl >> nth=0');
    check(await page.evaluate(() => document.getElementById('drawer').classList.contains('open')), `p${p}: tapping the first tile's name opens it`);
    await page.click('#dr-close'); await page.waitForTimeout(350);
    if(f.pill){
      await page.click('#today-tiles .tile-timer-pill');
      check(await page.evaluate(() => !!(window.PaceTimer.state() && window.PaceTimer.state().running)), `p${p}: the tile's timer button starts the timer`);
      await shot(page, `today-first-tile-p${p}-timer-running`);
      await page.evaluate(() => window.PaceTimer.stop());
    }
    await shot(page, `today-first-tile-p${p}`);
    await noErrors(a, `tiles p${p}`);
    await a.ctx.close();
  }
};

/* 8. Offline + install */
sections.offline_sw = async (browser, url) => {
  console.log('== service worker: install, offline boot, update on a new cache name');
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const assets = JSON.parse('[' + sw.match(/var ASSETS = \[([\s\S]*?)\];/)[1].replace(/\/\/[^\n]*/g, '').replace(/'/g, '"') + ']');
  const CACHE = sw.match(/var CACHE = '([^']+)'/)[1];
  const missing = assets.filter(a => a !== './' && !fs.existsSync(path.join(ROOT, a)));
  eq(missing, [], 'every file in the service worker asset list exists');
  // every module the app loads (static import graph from boot.js + the worker) is in the list
  const graph = new Set(); const walk = f => { if(graph.has(f)) return; graph.add(f); const src = fs.readFileSync(path.join(ROOT, f), 'utf8'); for(const m of src.matchAll(/(?:import\s[^'"]*?from\s*|import\s*\(?\s*)['"]\.\/([^'"]+)['"]/g)) walk(m[1]); };
  walk('boot.js'); graph.add('whisper-worker.js');
  const notCached = [...graph].filter(f => !assets.includes('./' + f));
  eq(notCached, [], 'every module the app imports is in the asset list');
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const linked = [...html.matchAll(/(?:href|src)="(?!https?:|#|data:)([^"]+)"/g)].map(m => m[1].replace(/^\.\//, '')).filter(f => !/^(boot\.js)$/.test(f));
  eq(linked.filter(f => !assets.includes('./' + f)), [], 'every same-origin file index.html links is in the asset list');

  // A server of our own, so the "new version" is what the network really serves
  // (the service worker's own fetches do not go through page routes).
  const http = await import('node:http');
  const over = {};
  const own = await new Promise(res => { const sv = http.createServer((q, r) => {
    let p = decodeURIComponent(q.url.split('?')[0]); if(p === '/') p = '/index.html';
    const f = path.join(ROOT, p);
    if(!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()){ r.writeHead(404); r.end(); return; }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' }[path.extname(f)] || 'application/octet-stream';
    r.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    r.end(over[p] ? over[p](fs.readFileSync(f, 'utf8')) : fs.readFileSync(f));
  }); sv.listen(0, '127.0.0.1', () => res({ url: `http://127.0.0.1:${sv.address().port}/index.html`, close: () => new Promise(r => sv.close(r)) })); });
  url = own.url;
  const ctx = await browser.newContext({ viewport: PHONE, timezoneId: TZ });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if(m.type() === 'error') errors.push(m.text()); });
  const fetched = new Set(); ctx.on('request', r => { if(r.serviceWorker()) fetched.add(new URL(r.url()).pathname); });
  await page.goto(url);
  // registration is https-only in boot.js; register the same file here (localhost is a secure context)
  await page.evaluate(() => navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready));
  await until(page, c => caches.keys().then(k => k.includes(c)), CACHE);
  const cached = await page.evaluate(async c => (await (await caches.open(c)).keys()).map(r => new URL(r.url).pathname), CACHE);
  eq(assets.map(a => a === './' ? '/' : a.slice(1)).filter(a => !cached.includes(a)), [], 'every asset was fetched into the cache');
  await page.reload(); await ready(page);
  check(await page.evaluate(() => !!navigator.serviceWorker.controller), 'second visit is served by the worker');
  await ctx.setOffline(true);
  await page.reload(); await ready(page);
  check(['onboarding-welcome', 'checkin', 'today'].includes(await screen(page)), 'boots offline after one visit');
  await page.evaluate(() => window.Pace.showScreen('dump'));
  await page.fill('#dump-textarea', 'call mum. water the plants');
  await page.click('#dump-sort-btn');
  check(await page.evaluate(() => document.getElementById('sort-sheet').classList.contains('open')), 'offline: simple sort still works');
  await ctx.setOffline(false);
  // new version: a new cache name and a changed file
  over['/sw.js'] = src => src.replace("'" + CACHE + "'", "'pace-v99'");
  over['/index.html'] = src => src.replace('<title>Pace</title>', '<title>Pace</title><meta name="pace-test" content="v99">');
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then(reg => reg.update()));
  await until(page, c => navigator.serviceWorker.getRegistration().then(r => !r.installing && !r.waiting && r.active && r.active.state === 'activated').then(ok => ok && caches.keys().then(k => k.includes('pace-v99') && !k.includes(c))), CACHE);
  await page.reload(); await ready(page);
  check(await page.evaluate(() => !!document.querySelector('meta[name="pace-test"]')), 'after the cache name changes, the next visit gets the new files');
  await page.evaluate(() => window.Pace.showScreen('categories'));
  await page.waitForTimeout(300);
  check(/pace-v99/.test(await page.textContent('#sett-version')), 'Settings shows the new build (' + await page.textContent('#sett-version') + ')');
  eq(errors.filter(e => !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(e)), [], 'no errors through install, offline and update');
  await ctx.close(); await own.close();
};

/* 9. Data written by the previous version (v23) */
sections.olddata = async (browser, url) => {
  console.log('== a v23 state boots, keeps everything, and ranks with real weights');
  // v23 wrote UTC days: a check-in at 17:30 in Los Angeles on Nov 14 was stored as 2026-11-15.
  const v23 = {
    tasks: [
      { id: 'a', name: 'Call pharmacy — refill', category: 'health', priority: 1, energy: 'body', capacity: 'low', types: ['physical'], why: '', notes: [], emotion: null, status: 'today', createdAt: '2026-11-10T18:00:00.000Z', completedAt: null },
      { id: 'b', name: 'Audit finances', category: 'admin', priority: 3, energy: 'mind', types: [], why: '', notes: [], emotion: null, status: 'today', createdAt: '2026-11-10T18:01:00.000Z', completedAt: null },
      { id: 'c', name: 'Film a TikTok', category: 'creative', priority: '2', types: [], why: '', notes: [], emotion: null, status: 'today', createdAt: '2026-11-10T18:02:00.000Z', completedAt: null },
      { id: 'd', name: 'Repaint the hallway', category: 'home', priority: 4, energy: 'body', capacity: 'high', types: [], why: '', notes: [], emotion: null, status: 'backlog', createdAt: '2026-11-01T18:00:00.000Z', completedAt: null },
      { id: 'e', name: 'Text mum back', category: 'social', priority: 4, energy: 'both', capacity: 'low', types: [], why: '', notes: [], emotion: null, status: 'not-today', createdAt: '2026-11-11T18:00:00.000Z', completedAt: null, puntCount: 1 },
      { id: 'f', name: 'Water the garden', category: 'home', priority: 5, energy: 'body', capacity: 'low', types: [], why: '', notes: [], emotion: null, status: 'done', createdAt: '2026-11-12T18:00:00.000Z', completedAt: '2026-11-15T01:30:00.000Z' },
      { id: 'g', name: 'Grout bottom panel — 1 hour', category: 'creative', status: 'today', createdAt: '2026-11-12T18:00:00.000Z', completedAt: null }
    ],
    profile: { name: 'Luz', intention: 'gentle', limitFactor: 'both' },
    categories: ['health', 'selfcare', 'creative', 'work', 'admin', 'home', 'social'], categoryParents: {},
    checkins: [
      { date: '2026-11-14', energy: 6, pain: 3, focus: 6, mood: 6, capacity: 'med', focusCategory: null },
      { date: '2026-11-15', energy: 2, pain: 8, focus: 3, mood: 4, capacity: 'low', focusCategory: 'health' }
    ],
    goals: [
      { id: 'g1', name: 'Build Pace app', why: 'I want to make something that helps people like me feel less alone.', pct: 35, color: '#1D9E75', expanded: true, tasks: ['Finish phase 2 JS', 'Write onboarding copy', 'Test with 3 users'], nextTask: { name: 'Fix sort screen bugs', category: 'creative', priority: 2 } },
      { id: 'g2', name: 'Stabilise my health routine', why: 'Consistency is the only thing that actually moves the needle.', pct: 55, color: '#EF9F27', expanded: false, tasks: ['Track symptoms daily', 'Schedule PT 2x/week'], nextTask: { name: 'Log symptoms today', category: 'health', priority: 2 } }
    ],
    wins: [], prefs: { reminders: false, flare: false, medTasks: 3 }, onboarded: true,
    lastCheckinDate: '2026-11-15', lastActiveDate: '2026-11-15',
    events: [
      { t: '2026-11-14T17:00:00.000Z', type: 'checkin', level: 'med', energy: 6, focus: 6, pain: 3, mood: 6 },
      { t: '2026-11-15T01:30:00.000Z', type: 'checkin', level: 'low', energy: 2, focus: 3, pain: 8, mood: 4 },
      { t: '2026-11-15T01:29:00.000Z', type: 'day_opened' }
    ]
  };
  const app = await open(browser, url, { state: v23, time: '2026-11-14T18:10:00-08:00' });
  const { page } = app;
  eq(await screen(page), 'today', 'checked in at 17:30 local: not asked again the same evening');
  const st = await S(page);
  eq(st.tasks.length, 7, 'no task disappears');
  eq(st.tasks.map(t => t.status), ['today', 'today', 'today', 'someday', 'today', 'done', 'today'], 'old statuses mapped to visible ones (backlog → someday, not-today → today)');
  check(st.tasks.every(t => [1, 2, 3, 4, 5].includes(t.priority) && ['body', 'mind', 'both'].includes(t.energy) && ['low', 'med', 'high'].includes(t.capacity)), 'missing/odd weights healed');
  eq(st.checkins.at(-1).date, DAY, 'evening check-in re-dated to the local day');
  check((await scores(page)).every(Number.isFinite), 'every score is a number');
  check(await page.isVisible('#strip-rank-note'), "the evening check-in shapes today's order");
  eq(await mosaic(page), await ranked(page), 'Today follows rankTasks');
  await clickTab(page, 'goals');
  eq(await page.$$eval('.goal-name', els => els.map(e => e.textContent)), ['Build Pace app', 'Stabilise my health routine'], 'old goals are kept and shown');
  await clickTab(page, 'someday');
  check(await page.isVisible('.cloud[data-task-id="d"]'), 'the old "backlog" task is visible in Someday');
  await page.evaluate(() => { window._renderProof(); });
  eq(await page.evaluate(() => document.querySelector('#proof-stats .proof-stat:last-child .pn').textContent), '1', 'the evening completion counts for today (streak 1)');
  await noErrors(app, 'old data');
  await app.ctx.close();
};

/* 10. Ranking robustness in the UI */
sections.robust = async (browser, url) => {
  console.log('== 0, 1 and 60 tasks; all one priority; rapid edits; manual order then a new check-in; reload');
  {
    const a = await open(browser, url, { state: makeState({ checkins: [LOW_CI()] }) });
    check(await a.page.isVisible('#today-empty'), '0 tasks: the empty state');
    eq(await a.page.textContent('#today-open-count'), '0 open', '0 open');
    await a.page.evaluate(() => window.Pace.showScreen('sort'));
    await clickTab(a.page, 'sort');
    check(await a.page.isVisible('#sort-empty'), '0 tasks: sort screen says done');
    await noErrors(a, '0 tasks'); await a.ctx.close();
  }
  {
    const a = await open(browser, url, { state: makeState({ tasks: [makeTask('Only one', { priority: 5 })], checkins: [LOW_CI()] }) });
    eq(await mosaic(a.page), ['Only one'], '1 task');
    await noErrors(a, '1 task'); await a.ctx.close();
  }
  {
    const many = Array.from({ length: 60 }, (_, i) => makeTask('Task ' + String(i).padStart(2, '0'), { id: 't' + i, priority: 1 + (i % 5), energy: ['body', 'mind', 'both'][i % 3], capacity: ['low', 'med', 'high'][(i >> 1) % 3], category: ['health', 'selfcare', 'creative', 'work', 'admin', 'home', 'social'][i % 7], createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() }));
    const a = await open(browser, url, { state: makeState({ tasks: many, checkins: [LOW_CI()] }), shots: true });
    const m = await mosaic(a.page);
    eq(m.length, 60, '60 tasks: all on the canvas or the plate');
    eq(m, await ranked(a.page), '60 tasks: order follows rankTasks');
    eq(await a.page.textContent('#today-open-count'), '60 open', '60 open');
    eq((await listView(a.page)).length, 60, '60 rows in the list view');
    await shot(a.page, 'today-60-tasks');
    await a.page.reload(); await ready(a.page);
    eq(await mosaic(a.page), m, '60 tasks: same order after reload');
    await noErrors(a, '60 tasks'); await a.ctx.close();
  }
  {
    const same = Array.from({ length: 8 }, (_, i) => makeTask('Same ' + i, { id: 's' + i, priority: 3, energy: 'mind', capacity: 'low', category: 'admin', createdAt: '2026-11-01T00:00:00.000Z' }));
    const a = await open(browser, url, { state: makeState({ tasks: same, checkins: [LOW_CI()] }) });
    const m1 = await mosaic(a.page);
    await a.page.reload(); await ready(a.page);
    eq(await mosaic(a.page), m1, 'all one priority, same timestamps: stable across reloads');
    eq(await listView(a.page), m1, 'and the list view agrees');
    // rapid edits in the drawer
    await a.page.evaluate(() => window.Pace.openDrawer('s5'));
    const seq = ['high', 'low', 'med', 'high', 'low', 'high'];
    for(let i = 0; i < 18; i++){ await a.page.click('#drawer [data-cap="' + seq[i % 6] + '"]'); await a.page.click('#drawer [data-energy="' + ['body', 'mind', 'both'][i % 3] + '"]'); }
    await a.page.click('#drawer .prio-seg[data-p="4"]'); await a.page.click('#drawer .prio-seg[data-p="2"]');
    const s5 = (await S(a.page)).tasks.find(t => t.id === 's5');
    eq([s5.capacity, s5.energy, s5.priority], ['high', 'both', 2], 'rapid drawer edits: the last choice is what is saved');
    eq(await mosaic(a.page), await ranked(a.page), 'rapid drawer edits: Today follows rankTasks');
    await a.page.click('#dr-close'); await a.page.waitForTimeout(350);
    // manual order in the list view, then a new check-in
    await a.page.evaluate(() => { window.Pace.store.get().prefs.todayView = 'list'; window.Pace.renderToday(); });
    await a.page.click('#today-list-view .tl-row[data-task-id="s7"] [data-dir="up"]');
    await a.page.click('#today-list-view .tl-row[data-task-id="s7"] [data-dir="up"]');
    const manual = await listView(a.page);
    eq(manual, ['Same 5', 'Same 0', 'Same 1', 'Same 2', 'Same 3', 'Same 7', 'Same 4', 'Same 6'], 'two ▲ taps move a task up two places in its band');
    await a.page.evaluate(() => window.Pace.showScreen('checkin'));
    await checkIn(a.page, { energy: 9, pain: 1, focus: 9 });
    await a.page.evaluate(() => window.Pace.showScreen('today'));
    const afterCi = await listView(a.page);
    eq(afterCi.indexOf('Same 7') < afterCi.indexOf('Same 6'), manual.indexOf('Same 7') < manual.indexOf('Same 6'), 'a new check-in keeps the manual move among equal tasks');
    eq(await mosaic(a.page), await ranked(a.page), 'after the new check-in: Today follows rankTasks');
    eq(await sortQueue(a.page), await ranked(a.page), 'and so does the sort queue');
    const final = await mosaic(a.page);
    await a.page.reload(); await ready(a.page);
    eq(await mosaic(a.page), final, 'identical after reload');
    await noErrors(a, 'robustness'); await a.ctx.close();
  }
};

/* ---------- run ---------- */
const srv = await serve(); const browser = await launch();
try {
  for(const [name, fn] of Object.entries(sections)){
    if(ONLY.length && !ONLY.includes(name)) continue;
    try { await fn(browser, srv.url); }
    catch(e){ failures++; console.log('  FAIL ' + name + ' threw: ' + (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n')); }
  }
} finally { await browser.close(); await srv.close(); }
console.log(failures ? `integration e2e: ${failures} failure(s), ${passes} passed` : `integration e2e: all ${passes} passed`);
process.exit(failures ? 1 : 0);
