// Owner's rules 3 and 4 in the real app: avoidance adds weight; repeats are deduped and
// merged with extra weight, without modals on the dump path. Also: drawer typing is
// never lost. Fixed clocks only (Los Angeles, pinned day). The AI API is mocked.
process.env.TZ = 'America/Los_Angeles';
import { serve, launch, makeState as makeStateReal, makeTask, mockAnthropic } from '../helpers.mjs';

const TZ = 'America/Los_Angeles';
const DAY = '2026-11-14', NEXT = '2026-11-15';
const T0 = DAY + 'T10:00:00-08:00';
const makeState = (over = {}) => makeStateReal(Object.assign({ lastCheckinDate: DAY, lastActiveDate: DAY }, over));
const LOW_CI = () => ({ date: DAY, energy: 3, pain: 5, focus: 4, mood: 5, capacity: 'low', focusCategory: null });

let failures = 0, passes = 0;
function check(cond, msg){ if(cond){ passes++; console.log('  ok   ' + msg); } else { failures++; console.log('  FAIL ' + msg); } }
function eq(a, b, msg){ const A = JSON.stringify(a), B = JSON.stringify(b); check(A === B, msg + (A === B ? '' : `  (got ${A}, want ${B})`)); }

async function open(browser, url, { state, ls = {}, time = T0 } = {}){
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: TZ });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push('console: ' + m.text()); });
  const seed = Object.assign({}, ls); if(state) seed['pace.state.v1'] = JSON.stringify(state);
  await page.addInitScript(seed => {
    if(!localStorage.getItem('__seeded')){ for(const k in seed) localStorage.setItem(k, seed[k]); localStorage.setItem('__seeded', '1'); }
    window.__toasts = []; new MutationObserver(() => { const t = document.getElementById('global-toast'); if(t && t.classList.contains('is-shown')){ const x = t.textContent.trim(); if(window.__toasts.at(-1) !== x) window.__toasts.push(x); } }).observe(document, { subtree: true, attributes: true, childList: true });
  }, seed);
  await page.clock.install({ time: new Date(time) });
  await page.goto(url); await ready(page);
  return { ctx, page, errors };
}
const ready = page => page.waitForFunction(() => window.Pace && document.querySelector('[data-screen].active'), null, { timeout: 8000 });
const S = page => page.evaluate(() => JSON.parse(JSON.stringify(window.Pace.store.get())));
const ranked = page => page.evaluate(async () => {
  const r = await import('./core-rank.js'); const d = await import('./core-dates.js');
  const s = window.Pace.store.get();
  return r.rankTasks(s.tasks, r.buildRankCtx(s, d.localDateStr())).map(t => t.name);
});
const modalShown = page => page.evaluate(() => document.getElementById('merge-modal').style.display === 'block');
async function dumpAndSort(page, text){
  await page.evaluate(() => { window.Pace.showScreen('dump'); window.__toasts.length = 0; });
  await page.fill('#dump-textarea', text);
  await page.click('#dump-sort-btn');
  await page.waitForFunction(() => !document.getElementById('dump-sort-btn').disabled && document.getElementById('sort-sheet').classList.contains('open'), null, { timeout: 8000 });
  await page.waitForTimeout(400);
}
async function confirm(page){
  await page.click('#ss-confirm-btn');
  await page.waitForFunction(() => !document.getElementById('ss-step-3').classList.contains('hidden'), null, { timeout: 5000 });
  return page.textContent('#ss-done-sub');
}
const rows = page => page.$$eval('#ss-list-1 .ss-row', els => els.map(e => ({ name: e.querySelector('.ss-name').textContent, note: (e.querySelector('.ss-merge-note') || {}).textContent || '', keep: !!e.querySelector('.ss-keep-separate') })));
async function noErrors(app, label){
  const errs = app.errors.filter(e => !/Failed to load resource/.test(e));
  check(errs.length === 0, label + ': no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
}

/* The person's open tasks for the repeat scenarios. */
const SEED = () => [
  makeTask('Call pharmacy — refill', { id: 'ph', category: 'health', priority: 3, energy: 'mind', capacity: 'low', notTodayUntil: NEXT, puntCount: 1, createdAt: '2026-11-10T09:00:00.000Z' }),
  makeTask('Book a PT appointment', { id: 'pt', category: 'health', priority: 3, energy: 'mind', capacity: 'low', status: 'someday', createdAt: '2026-11-09T09:00:00.000Z' }),
  makeTask('Water plants', { id: 'wp', category: 'home', priority: 3, energy: 'body', capacity: 'low', status: 'someday', createdAt: '2026-11-08T09:00:00.000Z' }),
  makeTask('Email landlord', { id: 'em', category: 'admin', priority: 3, energy: 'mind', capacity: 'low', createdAt: '2026-11-01T09:00:00.000Z' }),
  makeTask('Sort the post', { id: 'sp', category: 'admin', priority: 3, energy: 'mind', capacity: 'low', createdAt: '2026-11-02T09:00:00.000Z' }),
  makeTask('Do the laundry', { id: 'dl', category: 'home', priority: 3, energy: 'body', capacity: 'med', status: 'done', completedAt: '2026-11-13T18:00:00.000Z', createdAt: '2026-11-01T08:00:00.000Z' })
];
const aiTask = (title, priority, same_as, why = '') => ({ title, why, category: /stamps/i.test(title) ? 'admin' : 'health', priority, energy: 'mind', capacity: 'low', confidence: 0.9, source_text: title.toLowerCase(), same_as });

async function checkMerged(page, label, { stamps }){
  const st = await S(page);
  const ph = st.tasks.find(t => t.id === 'ph');
  check(ph.priority === 2 && ph.repeatCount === 2 && !('notTodayUntil' in ph) && ph.status === 'today', label + ': the paused pharmacy task gained priority and a repeat, and is back (' + JSON.stringify([ph.priority, ph.repeatCount, ph.notTodayUntil]) + ')');
  check(ph.notes.includes('came up again · ' + DAY), label + ': dated note');
  eq([ph.energy, ph.capacity, ph.category, ph.name], ['mind', 'low', 'health', 'Call pharmacy — refill'], label + ': existing weights and wording kept');
  eq(st.tasks.filter(t => /pharmacy/i.test(t.name)).length, 1, label + ': no duplicate pharmacy task');
  eq(st.tasks.filter(t => /stamps/i.test(t.name)).map(t => t.priority), [stamps], label + ': "buy stamps" said twice became one task, said loudly');
  const merged = st.events.filter(e => e.type === 'task_merged');
  check(merged.length >= 2 && merged.every(e => !JSON.stringify(e).match(/pharmacy|PT|plants|stamps/i)), label + ': task_merged events logged, with no task text');
  const order = await ranked(page);
  check(order.indexOf('Call pharmacy — refill') < order.indexOf('Email landlord') && order.indexOf('Call pharmacy — refill') < order.indexOf('Sort the post'), label + ': merged task moved up, ahead of the other priority-3 tasks: ' + order.join(' / '));
  return st;
}

const sections = {};

sections.ai_on = async (browser, url) => {
  console.log('== a dump repeating a paused task and a Someday task, and one new thing said twice — AI on (same_as)');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  let prompt = '';
  await mockAnthropic(page, body => {
    prompt = body.messages[0].content;
    const alias = name => (prompt.match(new RegExp('^(t\\d+): ' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'm')) || [])[1] || null;
    return { text: JSON.stringify({ tasks: [
      aiTask('Call the pharmacy about the refill', 3, alias('Call pharmacy — refill'), 'almost out'),
      aiTask('Book a PT appointment', 3, alias('Book a PT appointment')),
      aiTask('Buy stamps', 3, null),
      aiTask('Buy stamps', 3, null)
    ] }) };
  });
  await dumpAndSort(page, 'ring the pharmacy about my refill im almost out. PT is overdue. buy stamps. oh and buy stamps');
  const before = prompt.slice(0, prompt.lastIndexOf('<dump>'));
  check(/^t\d+: Call pharmacy — refill$/m.test(before) && /^t\d+: Book a PT appointment$/m.test(before), 'the prompt lists open tasks under aliases');
  check(!/\b(ph|pt|wp|em|sp)\b:/.test(before) && !before.includes('Do the laundry'), 'no real ids, and no done tasks');
  const r = await rows(page);
  eq(r.map(x => x.name), ['Call the pharmacy about the refill', 'Book a PT appointment', 'Buy stamps'], 'sheet: three rows, the repeated "buy stamps" shown once');
  check(/set aside for today/.test(r[0].note) && /Call pharmacy — refill/.test(r[0].note) && /more weight/.test(r[0].note) && r[0].keep, 'paused match: it comes back, with more weight — and a "keep as a separate task" control');
  check(/Someday/.test(r[1].note) && /comes|brings it back/.test(r[1].note), 'Someday match says it comes back: ' + r[1].note);
  check(!r[2].note, 'the new thing has no merge note');
  check(/2 already on your list/.test(await page.textContent('#ss-sub-1')), 'sheet subtitle counts what is already there');
  check(!(await modalShown(page)), 'no modal');
  const done = await confirm(page);
  check(!(await modalShown(page)), 'still no modal after confirming');
  check(/Added 1 task\./.test(done) && /2 tasks already on your list got more weight/.test(done), 'done line: ' + done);
  const st = await checkMerged(page, 'AI on', { stamps: 2 });
  const pt = st.tasks.find(t => t.id === 'pt');
  check(pt.status === 'today' && pt.priority === 2 && pt.repeatCount === 2, 'the Someday PT task (no word overlap: only the AI could match it) came back with more weight');
  check(st.tasks.find(t => t.id === 'ph').notes.includes('almost out'), 'the new why joined the notes');
  eq(st.tasks.length, SEED().length + 1, 'one task added in all');
  check(st.events.filter(e => e.type === 'task_merged').every(e => e.via === 'ai'), 'merges came from same_as');
  await noErrors(app, 'AI on'); await app.ctx.close();
};

sections.ai_off = async (browser, url) => {
  console.log('== the same idea with AI off: the matcher alone decides');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await dumpAndSort(page, 'call the pharmacy about my refill. water the plants. buy stamps. buy stamps. call mum');
  const r = await rows(page);
  eq(r.map(x => x.name), ['Call the pharmacy about my refill', 'Water the plants', 'Buy stamps', 'Call mum'], 'sheet rows (duplicates collapsed)');
  check(/set aside for today/.test(r[0].note) && /Someday/.test(r[1].note) && !r[2].note && !r[3].note, 'merge rows for the two repeats only');
  const done = await confirm(page);
  check(/Added 2 tasks\./.test(done) && /2 tasks already on your list got more weight/.test(done), 'done line: ' + done);
  const st = await checkMerged(page, 'AI off', { stamps: 2 });
  const wp = st.tasks.find(t => t.id === 'wp');
  check(wp.status === 'today' && wp.priority === 2 && wp.repeatCount === 2, 'the Someday plants task came back with more weight');
  eq(st.tasks.filter(t => /laundry/i.test(t.name)).length, 1, 'done tasks are never merge candidates');
  check(st.events.filter(e => e.type === 'task_merged').every(e => e.via === 'match'), 'merges came from the matcher');
  await noErrors(app, 'AI off'); await app.ctx.close();
};

sections.keep_separate = async (browser, url) => {
  console.log('== "keep as a separate task"');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await dumpAndSort(page, 'water the plants. call the pharmacy about my refill');
  await page.click('#ss-list-1 .ss-row:nth-child(1) .ss-keep-separate');
  let r = await rows(page);
  check(!r[0].note && !r[0].keep && /merge it/.test(await page.textContent('#ss-list-1 .ss-row:nth-child(1)')), 'the row becomes an ordinary new task, with a way back');
  check(/1 already on your list/.test(await page.textContent('#ss-sub-1')), 'subtitle updates');
  // change of heart and back again
  await page.click('#ss-list-1 .ss-row:nth-child(1) .ss-merge-again');
  check(!!(await rows(page))[0].note, '"merge it" restores the merge');
  await page.click('#ss-list-1 .ss-row:nth-child(1) .ss-keep-separate');
  const done = await confirm(page);
  check(/Added 1 task\./.test(done) && /1 task already on your list got more weight/.test(done), 'done line: ' + done);
  const st = await S(page);
  const plants = st.tasks.filter(t => /plants/i.test(t.name));
  eq(plants.length, 2, 'kept separate: two plant tasks');
  const old = plants.find(t => t.id === 'wp');
  eq([old.status, old.priority, old.repeatCount], ['someday', 3, undefined], 'the existing task is untouched');
  eq(st.tasks.find(t => t.id === 'ph').repeatCount, 2, 'the other row still merged');
  await noErrors(app, 'keep separate'); await app.ctx.close();
};

sections.same_target = async (browser, url) => {
  console.log('== two different items that point at the same open task: two rows, nothing vanishes');
  const app = await open(browser, url, { state: makeState({ tasks: [makeTask('Sort out the bank', { id: 'bk', category: 'admin', priority: 3, createdAt: '2026-11-10T09:00:00.000Z' })], checkins: [LOW_CI()] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  await mockAnthropic(page, body => {
    const alias = (body.messages[0].content.match(/^(t\d+): Sort out the bank$/m) || [])[1];
    return { text: JSON.stringify({ tasks: [aiTask('Call the bank about the card', 3, alias), aiTask('Email the bank statement to my accountant', 3, alias)] }) };
  });
  await dumpAndSort(page, 'call the bank about the card and email the bank statement to my accountant');
  let r = await rows(page);
  eq(r.map(x => x.name), ['Call the bank about the card', 'Email the bank statement to my accountant'], 'both items keep their own row');
  check(r.every(x => /Sort out the bank/.test(x.note) && x.keep), 'each row has its own merge note and its own "keep separate"');
  await page.click('#ss-list-1 .ss-row:nth-child(2) .ss-keep-separate');
  r = await rows(page);
  check(!!r[0].note && !r[1].note, '"keep separate" on the second row affects only that row');
  const done = await confirm(page);
  check(/Added 1 task\./.test(done) && /1 task already on your list got more weight/.test(done), 'done line: ' + done);
  const st = await S(page);
  check(st.tasks.some(t => t.name === 'Email the bank statement to my accountant'), 'the kept-separate item is a task');
  eq(st.tasks.find(t => t.id === 'bk').repeatCount, 2, 'the bank task merged once');
  await noErrors(app, 'same target'); await app.ctx.close();
};

sections.absorbed_keep = async (browser, url) => {
  console.log('== "keep separate" on a row that absorbed a second saying');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await dumpAndSort(page, 'water the plants. water plants');
  const r = await rows(page);
  eq(r.length, 1, 'said twice: one row');
  await page.click('#ss-list-1 .ss-row:nth-child(1) .ss-keep-separate');
  const done = await confirm(page);
  check(/Added 1 task\./.test(done) && !/more weight/.test(done), 'done line: ' + done);
  const st = await S(page);
  const plants = st.tasks.filter(t => /plants/i.test(t.name));
  eq(plants.length, 2, 'a new plants task next to the existing one');
  const fresh = plants.find(t => t.id !== 'wp');
  eq(fresh.priority, 2, 'the new task was said twice: one step up');
  const old = plants.find(t => t.id === 'wp');
  eq([old.status, old.priority, old.repeatCount], ['someday', 3, undefined], 'the existing task is untouched');
  await noErrors(app, 'absorbed keep'); await app.ctx.close();
};

sections.target_gone = async (browser, url) => {
  console.log('== a merge target finished or deleted while the sheet is open becomes an add');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await dumpAndSort(page, 'water the plants. call the pharmacy about my refill');
  check((await rows(page)).every(x => x.note), 'both rows start as merges');
  await page.evaluate(() => {
    const s = window.Pace.store.get();
    s.tasks = s.tasks.filter(t => t.id !== 'wp');                                       // deleted
    const ph = s.tasks.find(t => t.id === 'ph'); ph.status = 'done'; ph.completedAt = new Date().toISOString(); // finished
    window.Pace.store.save();
  });
  const done = await confirm(page);
  check(/Added 2 tasks\./.test(done) && !/more weight/.test(done), 'done line: ' + done);
  const st = await S(page);
  check(st.tasks.some(t => t.name === 'Water the plants' && t.status === 'today'), 'the plants item was added');
  check(st.tasks.some(t => t.name === 'Call the pharmacy about my refill' && t.status === 'today'), 'the pharmacy item was added');
  eq(st.tasks.find(t => t.id === 'ph').repeatCount, undefined, 'the finished task was not touched');
  await noErrors(app, 'target gone'); await app.ctx.close();
};

sections.ai_suggestion = async (browser, url) => {
  console.log('== same_as with no word in common: a suggestion, merge not selected');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  await mockAnthropic(page, body => {
    const alias = (body.messages[0].content.match(/^(t\d+): Call pharmacy — refill$/m) || [])[1];
    return { text: JSON.stringify({ tasks: [aiTask('Renew prescription', 3, alias), aiTask('Water the garden', 3, alias)] }) };
  });
  await dumpAndSort(page, 'renew prescription and water the garden');
  const txt = await page.$$eval('#ss-list-1 .ss-row', els => els.map(e => e.textContent));
  check(txt.every(t => /Is this the same as “Call pharmacy — refill”\? — merge it/.test(t)), 'both rows ask, with merge not selected');
  check((await rows(page)).every(x => !x.note), 'no "already on your list" line until chosen');
  await page.click('#ss-list-1 .ss-row:nth-child(1) .ss-merge-again');
  check(/Call pharmacy — refill/.test((await rows(page))[0].note), 'choosing "merge it" makes it a merge row');
  const done = await confirm(page);
  check(/Added 1 task\./.test(done) && /1 task already on your list got more weight/.test(done), 'done line: ' + done);
  const st = await S(page);
  check(st.tasks.some(t => t.name === 'Water the garden'), 'the unchosen suggestion was added as its own task');
  eq(st.tasks.find(t => t.id === 'ph').repeatCount, 2, 'the chosen one merged');
  await noErrors(app, 'ai suggestion'); await app.ctx.close();
};

sections.a11y = async (browser, url) => {
  console.log('== merge toggles: 44 px targets, focus stays in the row, changes are announced');
  const app = await open(browser, url, { state: makeState({ tasks: SEED(), checkins: [LOW_CI()] }) });
  const { page } = app;
  await dumpAndSort(page, 'buy stamps. water the plants');
  const h = await page.$eval('#ss-list-1 .ss-keep-separate', e => e.getBoundingClientRect().height);
  check(h >= 44, '"keep as a separate task" is at least 44 px tall (' + h + ')');
  await page.focus('#ss-list-1 .ss-row:nth-child(2) .ss-keep-separate');
  await page.keyboard.press('Enter');
  const f = await page.evaluate(() => { const a = document.activeElement; const rowsEls = [...document.querySelectorAll('#ss-list-1 .ss-row')]; return { cls: a.className, row: rowsEls.indexOf(a.closest('.ss-row')) }; });
  check(/ss-merge-again/.test(f.cls) && f.row === 1, 'focus is on the toggle in the same row after the list is rebuilt: ' + JSON.stringify(f));
  const h2 = await page.$eval('#ss-list-1 .ss-merge-again', e => e.getBoundingClientRect().height);
  check(h2 >= 44, '"merge it" is at least 44 px tall (' + h2 + ')');
  await page.clock.runFor(100);
  const live = await page.$eval('#ss-live', e => [e.getAttribute('aria-live'), e.textContent]);
  check(live[0] === 'polite' && /separate task/i.test(live[1]), 'announced politely: ' + live[1]);
  await page.keyboard.press('Enter');
  const f2 = await page.evaluate(() => document.activeElement.className);
  check(/ss-keep-separate/.test(f2), 'and back again, focus still on the row toggle');
  await page.clock.runFor(100);
  check(/merge|weight/i.test(await page.textContent('#ss-live')), 'announced: ' + (await page.textContent('#ss-live')));
  await noErrors(app, 'a11y'); await app.ctx.close();
};

sections.quick_add = async (browser, url) => {
  console.log('== quick-add keeps its single modal, with the new matcher');
  const app = await open(browser, url, { state: makeState({ tasks: [makeTask("Call mum's doctor about the results", { id: 'md', createdAt: '2026-11-10T09:00:00.000Z' })], checkins: [LOW_CI()] }) });
  const { page } = app;
  await page.evaluate(() => window._addTaskWithMerge({ id: 'n1', name: 'Call mum', category: 'social', priority: 3, energy: 'mind', capacity: 'low', types: [], why: '', notes: [], emotion: null, status: 'today', createdAt: new Date().toISOString(), completedAt: null }));
  check(!(await modalShown(page)), '"Call mum" is not "Call mum\'s doctor…": no modal, simply added');
  eq((await S(page)).tasks.length, 2, 'added as its own task');
  await page.evaluate(() => window._addTaskWithMerge({ id: 'n2', name: 'call mum’s doctor about results', category: 'health', priority: 1, energy: 'mind', capacity: 'low', types: [], why: '', notes: [], emotion: null, status: 'today', createdAt: new Date().toISOString(), completedAt: null }, null, { source: 'quick' }));
  await page.waitForFunction(() => document.getElementById('merge-modal').style.display === 'block');
  await page.click('#merge-btn-merge');
  const md = (await S(page)).tasks.find(t => t.id === 'md');
  eq([md.priority, md.repeatCount], [1, 2], 'merging an incoming urgent never weakens it: priority 1');
  eq((await S(page)).events.filter(e => e.type === 'task_merged').map(e => e.source), ['quick'], 'task_merged logged with its source');
  await noErrors(app, 'quick add'); await app.ctx.close();
};

sections.avoided = async (browser, url) => {
  console.log('== a task avoided on several days rises in order, but never past the next band');
  const tasks = [
    makeTask('Urgent form', { id: 'u1', priority: 1, energy: 'mind', capacity: 'high', category: 'admin', createdAt: '2026-11-01T09:00:00.000Z' }),
    makeTask('Book the vet', { id: 'h1', priority: 2, energy: 'mind', capacity: 'med', category: 'admin', createdAt: '2026-11-01T09:01:00.000Z' }),
    makeTask('Book a check-up', { id: 'm1', priority: 3, energy: 'mind', capacity: 'low', category: 'health', createdAt: '2026-11-01T09:02:00.000Z' }),
    makeTask('Run a bath', { id: 'm2', priority: 3, energy: 'mind', capacity: 'low', category: 'selfcare', createdAt: '2026-11-01T09:03:00.000Z' }),
    makeTask('Sketch for ten minutes', { id: 'm3', priority: 3, energy: 'mind', capacity: 'low', category: 'creative', createdAt: '2026-11-01T09:04:00.000Z' }),
    makeTask('Call the bank', { id: 'x', priority: 3, energy: 'mind', capacity: 'low', category: 'admin', createdAt: '2026-11-05T09:00:00.000Z' })
  ];
  const app = await open(browser, url, { state: makeState({ tasks }) });
  const { page } = app;
  const positions = [], days = ['2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18'];
  for(let i = 0; i < days.length; i++){
    if(i){
      await page.clock.setSystemTime(new Date(days[i] + 'T09:00:00-08:00'));
      await page.reload(); await ready(page);
      if(await page.evaluate(() => document.querySelector('[data-screen].active').dataset.screen === 'checkin')) await page.click('#ci-skip');
    }
    const st = await S(page);
    eq(st.tasks.find(t => t.id === 'x').puntCount || 0, i, days[i] + ': avoided ' + i + ' time(s) so far (a new day is not an avoidance)');
    const order = await ranked(page);
    positions.push(order.indexOf('Call the bank'));
    check(order.indexOf('Call the bank') > order.indexOf('Urgent form'), days[i] + ': never above the priority-1 task: ' + order.join(' / '));
    if(i < days.length - 1){ await page.evaluate(() => window.Pace.openDrawer('x')); await page.click('#dr-not-today'); }
  }
  console.log('       positions over the days: ' + positions.join(', '));
  check(positions.every((p, k) => k === 0 || p <= positions[k - 1]), 'never moves down as avoidances add up');
  eq(positions, [5, 3, 2, 2, 2], 'it rose past the other priority-3 tasks, one avoidance at a time');
  const order = await ranked(page);
  check(order.indexOf('Call the bank') > order.indexOf('Book the vet'), 'and stays within reach of its band: not past the priority-2 task on a day it fits no better');
  await noErrors(app, 'avoided'); await app.ctx.close();
};

sections.breakdown_fresh = async (browser, url) => {
  console.log('== breakdown steps start fresh: they do not inherit the parent\'s avoidances or repeats');
  const app = await open(browser, url, { state: makeState({ tasks: [makeTask('Sort out car insurance', { id: 'ins', priority: 2, puntCount: 4, puntLog: ['a', 'b', 'c', 'd'], repeatCount: 3 })], checkins: [LOW_CI()] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  await mockAnthropic(page, () => ({ text: JSON.stringify({ steps: [
    { title: 'Find the policy email', energy: 'mind', capacity: 'low' }, { title: 'Note the renewal date', energy: 'mind', capacity: 'low' }, { title: 'Open one comparison site', energy: 'mind', capacity: 'low' }
  ] }) }));
  await page.evaluate(() => window.Pace.openDrawer('ins'));
  await page.click('#dr-breakdown-btn');
  await page.waitForFunction(() => document.getElementById('bd-ai-hint'), null, { timeout: 5000 });
  await page.click('#bd-confirm');
  const steps = (await S(page)).tasks.filter(t => t.groupId);
  check(steps.length >= 3 && steps.every(t => !t.puntCount && !t.puntLog && !t.repeatCount), 'steps carry no avoidance or repeat count');
  await noErrors(app, 'breakdown'); await app.ctx.close();
};

sections.sort_skip = async (browser, url) => {
  console.log('== Sort: skipping, and swiping an important task to later, are avoidances too');
  const app = await open(browser, url, { state: makeState({ tasks: [makeTask('Call the bank', { id: 'x', priority: 2 }), makeTask('Fold towels', { id: 'y', priority: 3 })] }) });
  const { page } = app;
  await page.evaluate(() => window.Pace.showScreen('today'));
  await page.click('[data-screen].active .tabbar [data-tab="sort"]');
  eq(await page.evaluate(() => document.querySelector('#sort-stage .sort-card.front .sc-name')?.textContent), 'Call the bank', 'first card');
  await page.click('#sort-skip');
  eq((await S(page)).tasks.find(t => t.id === 'x').puntCount, 1, 'skip counted as an avoidance');
  // swipe the important one to later (left): counted too
  await page.click('[data-screen].active .tabbar [data-tab="sort"]');
  const card = await page.$('#sort-stage .sort-card.front');
  const box = await card.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(500);
  const x = (await S(page)).tasks.find(t => t.id === 'x');
  eq([x.puntCount, x.priority], [2, 3], 'swipe-left on a priority-2 task: avoidance counted (and it moved to later)');
  await noErrors(app, 'sort skip'); await app.ctx.close();
};

sections.typing = async (browser, url) => {
  console.log('== typing in the drawer: saves are batched, and nothing typed is ever lost');
  const why = 'because the pharmacy shuts at six';
  const typeAndCount = async (page, sel) => page.evaluate(async ({ sel, why }) => {
    const st = window.Pace.store; let n = 0; const orig = st.save; st.save = function(){ n++; return orig.apply(this, arguments); };
    const el = document.querySelector(sel);
    for(let i = 1; i <= why.length; i++){ el.value = why.slice(0, i); el.dispatchEvent(new Event('input', { bubbles: true })); }
    st.save = orig; return n;
  }, { sel, why });
  const app = await open(browser, url, { state: makeState({ tasks: [makeTask('Call the pharmacy', { id: 'ph' })] }) });
  const { page } = app;
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pace.state.v1')).tasks[0].why);
  // 1) close right away
  await page.evaluate(() => window.Pace.openDrawer('ph'));
  const saves = await typeAndCount(page, '#dr-why');
  check(saves <= 1, why.length + ' keystrokes, ' + saves + ' saves while typing (was one per keystroke)');
  await page.click('#dr-close');
  eq(await stored(), why, 'closing the drawer straight away keeps every character');
  await page.reload(); await ready(page);
  eq((await S(page)).tasks[0].why, why, 'and it is still there after a reload');
  // 2) switching screen, page hidden, pagehide: each flushes
  for(const [label, leave] of [
    ['screen change', () => page.evaluate(() => window.Pace.showScreen('dump'))],
    ['page hidden', () => page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); })],
    ['pagehide', () => page.evaluate(() => window.dispatchEvent(new Event('pagehide')))],
    ['blur', () => page.evaluate(() => document.getElementById('dr-why').dispatchEvent(new Event('blur')))]
  ]){
    await page.evaluate(() => { window.Pace.showScreen('today'); window.Pace.openDrawer('ph'); });
    await page.evaluate(label => { const el = document.getElementById('dr-why'); el.value = 'typed then ' + label; el.dispatchEvent(new Event('input', { bubbles: true })); }, label);
    await leave();
    eq(await stored(), 'typed then ' + label, label + ': saved at once');
  }
  // and with the drawer left open, it saves on its own shortly after typing stops
  await page.evaluate(() => { window.Pace.showScreen('today'); window.Pace.openDrawer('ph'); const el = document.getElementById('dr-why'); el.value = 'left open'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  check(await stored() !== 'left open', 'not saved on the keystroke itself');
  await page.clock.runFor(450);
  eq(await stored(), 'left open', 'saved about 400 ms after the last keystroke');
  await page.click('#dr-close');
  // 3) the profile fields in Settings
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); window.Pace.showScreen('categories'); });
  const nSaves = await typeAndCount(page, '#prof-name-input');
  check(nSaves <= 1, 'profile name: ' + nSaves + ' saves while typing');
  await page.evaluate(() => window.Pace.showScreen('today'));
  eq(await page.evaluate(() => JSON.parse(localStorage.getItem('pace.state.v1')).profile.name), why, 'profile name kept on leaving Settings');
  await page.evaluate(() => window.Pace.showScreen('categories'));
  await page.evaluate(() => { const el = document.getElementById('prof-intention'); el.value = 'gentle days'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  eq(await page.evaluate(() => JSON.parse(localStorage.getItem('pace.state.v1')).profile.intention), 'gentle days', 'intention kept on pagehide');
  await noErrors(app, 'typing'); await app.ctx.close();
};

/* ---------- run ---------- */
const ONLY = (process.env.ONLY || '').split(',').filter(Boolean);
const srv = await serve(); const browser = await launch();
try {
  for(const [name, fn] of Object.entries(sections)){
    if(ONLY.length && !ONLY.includes(name)) continue;
    try { await fn(browser, srv.url); }
    catch(e){ failures++; console.log('  FAIL ' + name + ' threw: ' + (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n')); }
  }
} finally { await browser.close(); await srv.close(); }
console.log(failures ? `weighting e2e: ${failures} failure(s), ${passes} passed` : `weighting e2e: all ${passes} passed`);
process.exit(failures ? 1 : 0);
