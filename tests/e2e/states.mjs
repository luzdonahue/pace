// E2E: local days, resume, not-today, backup round trip, healing, timer, goals (states agent).
// Standalone: node tests/e2e/states.mjs — exits non-zero on failure.
import fs from 'node:fs';
import { serve, launch, makeState, makeTask, activeScreen } from '../helpers.mjs';

const LA = 'America/Los_Angeles', AKL = 'Pacific/Auckland';
const failures = []; let passed = 0;
function check(cond, msg){ if(cond){ passed++; } else { failures.push(msg); console.log('  FAIL: '+msg); } }
function eq(a, b, msg){ check(JSON.stringify(a)===JSON.stringify(b), msg+' (got '+JSON.stringify(a)+', want '+JSON.stringify(b)+')'); }

/* Open the app with a fake clock in a given zone. Seeds localStorage once per context. */
async function open(browser, url, {state, tz, time, ls={}}){
  const ctx = await browser.newContext({ viewport:{width:400,height:850}, timezoneId: tz, acceptDownloads:true });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e=>errors.push('pageerror: '+e.message));
  page.on('console', m=>{ if(m.type()==='error') errors.push('console: '+m.text()); });
  const seed = Object.assign({}, ls); if(state) seed['pace.state.v1'] = JSON.stringify(state);
  await page.addInitScript(seed=>{
    if(!localStorage.getItem('__seeded')){ for(const k in seed) localStorage.setItem(k, seed[k]); localStorage.setItem('__seeded','1'); }
  }, seed);
  await page.clock.install({ time: new Date(time) });
  await page.goto(url);
  await ready(page);
  return { ctx, page, errors };
}
async function ready(page){
  await page.waitForFunction(()=>window.Pace && document.querySelector('[data-screen].active'), null, {timeout:8000});
}
async function reloadAt(page, time){
  await page.clock.setSystemTime(new Date(time));
  await page.reload(); await ready(page);
}
const S = page => page.evaluate(()=>JSON.parse(JSON.stringify(window.Pace.store.get())));
async function resume(page, time){
  // the app was in the background; the clock moved on; the page becomes visible again
  await page.clock.setSystemTime(new Date(time));
  await page.evaluate(()=>{ document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true})); });
}
async function completeViaDrawer(page, id){
  await page.evaluate(id=>window.Pace.openDrawer(id), id);
  await page.evaluate(()=>document.getElementById('dr-done').click());
  await page.clock.runFor(400);
}
async function weeklyTodayCount(page){
  return page.evaluate(()=>{ window._renderWeekly(); const row=document.querySelector('#wk-days .wk-day.is-today .done'); return row ? row.textContent : null; });
}
async function proofStreak(page){
  return page.evaluate(()=>{ window._renderProof(); const pn=[...document.querySelectorAll('#proof-stats .proof-stat')].find(e=>/streak/i.test(e.textContent)); return pn ? pn.querySelector('.pn').textContent : null; });
}

const scenarios = {
  async 'LA: check in once per local day; evening completion lands on the right day'(browser, url){
    const t1 = makeTask('Evening walk', {id:'walk'});
    const state = makeState({tasks:[t1], lastCheckinDate:null, lastActiveDate:null, dayConvention:'local'});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T10:00:00-08:00'});
    eq(await activeScreen(page), 'checkin', 'check-in shown at 10:00');
    await page.click('#ci-continue');
    eq((await S(page)).lastCheckinDate, '2026-11-14', 'check-in saved under the local day');
    eq((await S(page)).checkins.at(-1).date, '2026-11-14', 'check-in record dated locally');
    await reloadAt(page, '2026-11-14T16:30:00-08:00');
    eq(await activeScreen(page), 'today', 'no second check-in at 16:30 (UTC is already tomorrow)');
    await page.clock.setSystemTime(new Date('2026-11-14T20:00:00-08:00'));
    await completeViaDrawer(page, 'walk');
    const done = (await S(page)).tasks.find(t=>t.id==='walk');
    eq(done.status, 'done', 'task completed');
    check(done.completedAt.startsWith('2026-11-15T04:00'), 'completedAt stays a full UTC ISO timestamp');
    eq(await weeklyTodayCount(page), '1 done', 'weekly: evening completion is on today\'s row');
    eq(await page.evaluate(()=>document.querySelector('#wk-stats .wk-stat .wn').textContent), '1', 'weekly: done count this week');
    eq(await proofStreak(page), '1', 'proof: streak counts today');
    await reloadAt(page, '2026-11-14T23:30:00-08:00');
    eq(await activeScreen(page), 'today', 'still no check-in at 23:30');
    await reloadAt(page, '2026-11-15T08:00:00-08:00');
    eq(await activeScreen(page), 'checkin', 'next local morning asks for a check-in');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Auckland early morning: the local day, not yesterday-in-UTC'(browser, url){
    const state = makeState({tasks:[makeTask('Tea', {id:'tea'})], lastCheckinDate:'2026-11-14', lastActiveDate:'2026-11-14', dayConvention:'local'});
    const { ctx, page, errors } = await open(browser, url, {state, tz:AKL, time:'2026-11-15T06:15:00+13:00'});
    eq(await activeScreen(page), 'checkin', 'new local day asks for a check-in at 06:15');
    await page.click('#ci-continue');
    eq((await S(page)).lastCheckinDate, '2026-11-15', 'saved as the local day (UTC says the 14th)');
    await reloadAt(page, '2026-11-15T12:30:00+13:00');
    eq(await activeScreen(page), 'today', 'no repeat check-in at 12:30 (UTC date changed at 13:00 the day before)');
    await completeViaDrawer(page, 'tea');
    eq(await weeklyTodayCount(page), '1 done', 'weekly: today\'s row');
    eq(await proofStreak(page), '1', 'proof: streak');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Upgrade day: an old UTC-dated evening check-in is honoured'(browser, url){
    // Old app: checked in at 17:30 LA on the 14th → stored as UTC date 2026-11-15
    const state = makeState({tasks:[makeTask('x')], lastCheckinDate:'2026-11-15', lastActiveDate:'2026-11-15',
      checkins:[{date:'2026-11-15', energy:6, pain:3, focus:5, mood:7, capacity:'med'}],
      events:[{t:'2026-11-15T01:30:00.000Z', type:'checkin', level:'med', energy:6, focus:5, pain:3, mood:7}]});
    delete state.dayConvention;
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T20:00:00-08:00'});
    eq(await activeScreen(page), 'today', 'not asked to check in twice on upgrade day');
    const s = await S(page);
    eq(s.lastCheckinDate, '2026-11-14', 'marker re-dated to the local day');
    eq(s.checkins[0].date, '2026-11-14', 'check-in record re-dated from its event');
    eq(s.dayConvention, 'local', 'migration recorded');
    const ciCount = await page.evaluate(()=>{ window._renderWeekly(); return document.querySelectorAll('#wk-stats .wk-stat .wn')[2].textContent; });
    eq(ciCount, '1', 'weekly still counts the check-in');
    await reloadAt(page, '2026-11-15T07:00:00-08:00');
    eq(await activeScreen(page), 'checkin', 'next morning asks as normal');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Resume across midnight: check-in appears, but never over unsaved work'(browser, url){
    const state = makeState({tasks:[makeTask('Read', {id:'r'})], lastCheckinDate:'2026-11-14', lastActiveDate:'2026-11-14', dayConvention:'local'});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T23:40:00-08:00'});
    eq(await activeScreen(page), 'today', 'evening: today screen');
    // plain resume next morning from the Today screen → check-in
    await resume(page, '2026-11-15T07:10:00-08:00');
    eq(await activeScreen(page), 'checkin', 'resume next morning shows the check-in');
    eq((await S(page)).lastActiveDate, '2026-11-15', 'rollover ran on resume');
    // same-day resume after skipping the check-in does not nag
    await page.click('#ci-skip');
    await resume(page, '2026-11-15T09:00:00-08:00');
    eq(await activeScreen(page), 'today', 'same-day resume after skipping stays on Today');

    // unsaved dump text: wait
    await page.evaluate(()=>window.Pace.showScreen('dump'));
    await page.fill('#dump-textarea', 'call the pharmacy and');
    await resume(page, '2026-11-16T07:00:00-08:00');
    eq(await activeScreen(page), 'dump', 'not yanked off the dump screen with unsaved text');
    eq(await page.inputValue('#dump-textarea'), 'call the pharmacy and', 'dump text intact');
    await page.clock.runFor(61000);
    eq(await activeScreen(page), 'dump', 'still waiting a minute later while text is there');
    // they go back to Today (text kept in the box) → now it is safe
    await page.locator('[data-screen="dump"] [data-tab="today"]').first().click().catch(()=>page.evaluate(()=>window.Pace.showScreen('today')));
    eq(await activeScreen(page), 'today', 'went back to Today');
    await page.clock.runFor(61000);
    eq(await activeScreen(page), 'checkin', 'check-in shown once it is safe');
    eq(await page.inputValue('#dump-textarea'), 'call the pharmacy and', 'dump text still kept');

    // open drawer: wait
    await page.click('#ci-skip');
    await page.evaluate(()=>window.Pace.openDrawer('r'));
    await resume(page, '2026-11-17T07:00:00-08:00');
    eq(await page.evaluate(()=>document.getElementById('drawer').classList.contains('open')), true, 'drawer left open');
    eq(await activeScreen(page), 'today', 'no screen change while the drawer is open');
    await page.evaluate(()=>window.closeDrawer());
    await page.clock.runFor(61000);
    eq(await activeScreen(page), 'checkin', 'check-in after the drawer closes');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Not today: hidden until tomorrow, survives reload, clears at rollover'(browser, url){
    const state = makeState({tasks:[makeTask('Call the bank', {id:'bank', priority:1}), makeTask('Other', {id:'o'})], lastCheckinDate:'2026-11-14', lastActiveDate:'2026-11-14', dayConvention:'local'});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T21:00:00-08:00'});
    await page.evaluate(()=>window.Pace.openDrawer('bank'));
    await page.evaluate(()=>document.getElementById('dr-not-today').click());
    let t = (await S(page)).tasks.find(x=>x.id==='bank');
    eq(t.notTodayUntil, '2026-11-15', 'hidden until tomorrow (local), not the UTC day after');
    eq(t.status, 'today', 'status stays today');
    eq(t.puntCount, 1, 'punt counted'); eq(t.puntLog.length, 1, 'punt logged');
    const plate = d => page.evaluate(async d=>{ const m = await import('./core-rank.js'); const s = window.Pace.store.get();
      return { on: m.isOnPlate(s.tasks.find(x=>x.id==='bank'), d), ranked: m.rankTasks(s.tasks, {todayStr:d}).map(x=>x.id) }; }, d);
    let p = await plate('2026-11-14');
    eq(p.on, false, 'isOnPlate false today'); check(!p.ranked.includes('bank'), 'rankTasks leaves it out today');
    await reloadAt(page, '2026-11-14T23:00:00-08:00');
    eq((await S(page)).tasks.find(x=>x.id==='bank').notTodayUntil, '2026-11-15', 'survives reload');
    // the emotion-card "not today" behaves the same
    await page.evaluate(()=>{ window.Pace.openDrawer('o'); document.getElementById('resp-not-today').click(); });
    eq((await S(page)).tasks.find(x=>x.id==='o').notTodayUntil, '2026-11-15', 'resp-not-today also pauses until tomorrow');
    await reloadAt(page, '2026-11-15T08:00:00-08:00');
    t = (await S(page)).tasks.find(x=>x.id==='bank');
    eq('notTodayUntil' in t, false, 'rollover cleared the pause');
    eq(t.puntCount, 1, 'punt count kept');
    p = await plate('2026-11-15');
    eq(p.on, true, 'back on the plate the next local day'); check(p.ranked.includes('bank'), 'ranked again');
    console.log('  note: Today tiles are not asserted here — renderToday on this branch does not filter by isOnPlate yet');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Backup: export then import returns an equivalent state'(browser, url){
    const state = makeState({dayConvention:'local', lastCheckinDate:'2026-11-14', lastActiveDate:'2026-11-14',
      profile:{name:'T', intention:'gently', limitFactor:'mind'},
      tasks:[
        makeTask('Someday: learn the cello', {id:'sd', status:'someday', category:'creative', energy:'mind', capacity:'high', priority:4}),
        makeTask('Paused', {id:'p', notTodayUntil:'2026-11-15', puntCount:2, puntLog:['2026-11-14T20:00:00.000Z'], rank:0.5, repeatCount:2, minutesGiven:25}),
        makeTask('Let go', {id:'lg', status:'done', letGo:true, completedAt:'2026-11-14T22:00:00.000Z'}),
      ],
      checkins:[{date:'2026-11-14', energy:6, pain:3, focus:5, mood:7, capacity:'high', focusCategory:'health'}],
      goals:[{id:'g', name:'Mine', why:'w', pct:30, color:'#1D9E75', expanded:false, tasks:['a'], nextTask:{name:'n', category:'health', priority:2}}]});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T21:00:00-08:00'});
    const before = await S(page);
    const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(()=>document.getElementById('export-data-btn').click())]);
    eq(dl.suggestedFilename(), 'pace-backup-2026-11-14.json', 'backup filename uses the local day');
    const file = await dl.path();
    // wipe, then import the file
    await page.evaluate(()=>{ const s=window.Pace.store.get(); s.tasks=[]; s.goals=[]; window.Pace.store.save(); });
    page.once('dialog', d=>d.accept());
    await page.setInputFiles('#import-data-file', file);
    await page.waitForFunction(()=>/Imported/.test(document.getElementById('data-msg').textContent));
    const after = await S(page);
    eq(after, before, 'imported state equals exported state');
    eq(after.tasks.find(t=>t.id==='sd').status, 'someday', 'Someday task stays Someday');
    eq(await page.evaluate(()=>{ window._renderSomeday(); return document.getElementById('sd-count').textContent; }), '1', 'Someday screen shows it');
    eq(after.checkins[0].capacity, 'high', 'check-in level kept (was zeroed before)');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Healing: old backlog / not-today tasks become visible; missing weights get defaults'(browser, url){
    const state = makeState({dayConvention:'local', tasks:[
      {id:'b1', name:'Old backlog idea', category:'home', priority:3, status:'backlog', createdAt:'2025-01-01T00:00:00Z', completedAt:null},
      {id:'n1', name:'Old not-today', category:'admin', status:'not-today', createdAt:'2025-01-01T00:00:00Z', completedAt:null},
    ]});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T12:00:00-08:00'});
    const s = await S(page);
    eq(s.tasks.find(t=>t.id==='b1').status, 'someday', 'backlog → someday');
    eq(s.tasks.find(t=>t.id==='n1').status, 'today', 'not-today → today');
    for(const t of s.tasks){ check(t.priority>=1&&t.priority<=5 && ['body','mind','both'].includes(t.energy) && ['low','med','high'].includes(t.capacity), t.id+' has valid weights'); }
    eq(await page.evaluate(()=>{ window._renderSomeday(); return document.getElementById('sd-count').textContent; }), '1', 'Someday shows the healed task');
    const stored = await page.evaluate(()=>JSON.parse(localStorage.getItem('pace.state.v1')).tasks.map(t=>t.status));
    eq(stored, ['someday','today'], 'healed statuses persisted');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Timer: two tasks with the same name'(browser, url){
    const state = makeState({dayConvention:'local', tasks:[makeTask('Stretch', {id:'s1'}), makeTask('Stretch', {id:'s2'})]});
    const { ctx, page, errors } = await open(browser, url, {state, tz:LA, time:'2026-11-14T12:00:00-08:00'});
    await page.evaluate(()=>window.Pace.openDrawer('s2'));
    await page.evaluate(()=>document.getElementById('dr-timer-10').click());
    eq(await page.evaluate(()=>window.PaceTimer.state().taskId), 's2', 'timer runs for the open task');
    await page.clock.runFor(1500);
    check(/^Running/.test(await page.textContent('#dr-timer-status')), 'drawer shows Running for the open task');
    await page.evaluate(()=>{ window.closeDrawer(); window.Pace.openDrawer('s1'); });
    await page.clock.runFor(1500);
    eq(await page.textContent('#dr-timer-status'), 'Timer running for another task', 'the other same-named task is not mistaken for it');
    await page.evaluate(()=>window.closeDrawer());
    await page.clock.runFor(10*60*1000);
    const s = await S(page);
    eq(s.tasks.find(t=>t.id==='s2').minutesGiven, 10, 'minutes credited to the right task');
    eq(s.tasks.find(t=>t.id==='s1').minutesGiven, undefined, 'the other task untouched');
    eq(errors, [], 'no page errors');
    await ctx.close();
  },

  async 'Goals: empty on first run, samples opt-in, existing goals kept'(browser, url){
    const { ctx, page, errors } = await open(browser, url, {state:makeState({dayConvention:'local'}), tz:LA, time:'2026-11-14T12:00:00-08:00'});
    await page.evaluate(()=>window._renderGoals());
    eq(await page.locator('#goals-list .goal-card').count(), 0, 'no goal cards on first run');
    check(/No goals yet/.test(await page.textContent('#goals-list')), 'gentle empty state shown');
    eq((await S(page)).goals, [], 'nothing seeded into storage');
    await page.evaluate(()=>window._renderGoals());
    eq((await S(page)).goals, [], 'still nothing after re-rendering an empty list');
    await page.evaluate(()=>document.getElementById('load-sample-btn').click());
    await page.evaluate(()=>window._renderGoals());
    check(await page.locator('#goals-list .goal-card').count() > 0, 'sample goals appear after "Load sample data"');
    await ctx.close();
    // existing user with goals keeps exactly them
    const mine = [{id:'m', name:'My goal', why:'', pct:10, color:'#378ADD', expanded:false, tasks:[], nextTask:null}];
    const r2 = await open(browser, url, {state:makeState({dayConvention:'local', goals:mine}), tz:LA, time:'2026-11-14T12:00:00-08:00'});
    await r2.page.evaluate(()=>window._renderGoals());
    eq((await S(r2.page)).goals.map(g=>g.id), ['m'], 'existing goals untouched');
    eq(errors.concat(r2.errors), [], 'no page errors');
    await r2.ctx.close();
  },
};

const srv = await serve(); const browser = await launch();
try {
  for(const [name, fn] of Object.entries(scenarios)){
    console.log('- '+name);
    try { await fn(browser, srv.url); }
    catch(e){ failures.push(name+': '+e.message); console.log('  FAIL (threw): '+e.message.split('\n')[0]); }
  }
} finally { await browser.close(); await srv.close(); }
console.log(`states e2e: ${passed} checks passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
