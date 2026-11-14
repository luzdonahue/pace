// Task lifecycle + local days (states agent). Run: node --test tests/unit/
import './setup.mjs';
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { store, storageAdapter, sanitizeState, healTask, migrateLegacyDays, addDaysLocal, loadSampleData, DEFAULT_STATE, SAMPLE_GOALS } = await import('../../core-store.js');
await storageAdapter.init(); // as the app does at boot: nothing is persisted before init settles (no IndexedDB in Node)
const { rolloverTasks, calcStreak, dateStr, getMondayOfWeek } = await import('../../core-logic.js');
const { localDateStr, localDayOfISO } = await import('../../core-dates.js');
const { isOnPlate, rankTasks } = await import('../../core-rank.js');

const ORIG_TZ = process.env.TZ;
function at(tz, isoUtc){
  process.env.TZ = tz;
  try{ mock.timers.reset(); }catch(e){}
  mock.timers.enable({ apis: ['Date'], now: new Date(isoUtc).getTime() });
}
afterEach(()=>{ try{ mock.timers.reset(); }catch(e){} process.env.TZ = ORIG_TZ || ''; if(!ORIG_TZ) delete process.env.TZ; });

function task(name, over={}){
  return Object.assign({id:Math.random().toString(36).slice(2,10),name,category:'admin',priority:3,energy:'both',capacity:'med',types:[],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null}, over);
}
function loadState(s){
  localStorage.setItem('pace.state.v1', JSON.stringify(s));
  return store.load();
}

test('Los Angeles evening: completion counts on the local day and the streak sees it', ()=>{
  // 2026-11-14 20:30 in LA == 2026-11-15T04:30Z (UTC already says "tomorrow")
  at('America/Los_Angeles', '2026-11-15T04:30:00Z');
  assert.equal(localDateStr(), '2026-11-14');
  const done = task('evening thing', {status:'done', completedAt:new Date().toISOString()});
  assert.equal(done.completedAt.slice(0,10), '2026-11-15'); // the old (wrong) derivation
  assert.equal(localDayOfISO(done.completedAt), '2026-11-14');
  assert.equal(calcStreak({tasks:[done]}), 1);
  assert.equal(dateStr(getMondayOfWeek(0)), '2026-11-09');
});

test('Auckland early morning: day is the local day, not yesterday-in-UTC', ()=>{
  // 2026-11-15 06:15 NZDT == 2026-11-14T17:15Z
  at('Pacific/Auckland', '2026-11-14T17:15:00Z');
  assert.equal(localDateStr(), '2026-11-15');
  const done = task('morning thing', {status:'done', completedAt:new Date().toISOString()});
  assert.equal(calcStreak({tasks:[done]}), 1);
});

test('saveCheckin records the local day; _checkinLevel finds it in the evening', ()=>{
  at('America/Los_Angeles', '2026-11-15T03:00:00Z'); // 19:00 local on the 14th
  loadState({tasks:[], checkins:[], onboarded:true, dayConvention:'local'});
  store.saveCheckin({date:localDateStr(), energy:5, pain:5, focus:5, mood:5, capacity:'med'});
  assert.equal(store.get().lastCheckinDate, '2026-11-14');
  assert.equal(store._checkinLevel(), 'med');
});

test('markNotToday hides until the next local day and keeps punt tracking', ()=>{
  at('America/Los_Angeles', '2026-11-15T05:00:00Z'); // 21:00 local on the 14th
  const t = task('call the bank', {puntCount:1, puntLog:['x']});
  loadState({tasks:[t, task('other')], checkins:[], onboarded:true, dayConvention:'local'});
  store.markNotToday(t.id);
  const s = store.get(); const saved = s.tasks.find(x=>x.id===t.id);
  assert.equal(saved.notTodayUntil, '2026-11-15');
  assert.equal(saved.status, 'today');
  assert.equal(saved.puntCount, 2);
  assert.equal(saved.puntLog.length, 2);
  assert.equal(s.tasks.at(-1).id, t.id, 'moved to the end');
  assert.equal(isOnPlate(saved, '2026-11-14'), false);
  assert.ok(!rankTasks(s.tasks, {todayStr:'2026-11-14'}).some(x=>x.id===t.id));
  // survives a reload
  const again = store.load().tasks.find(x=>x.id===t.id);
  assert.equal(again.notTodayUntil, '2026-11-15');
  // next local day: visible again, and rollover clears the pause
  assert.equal(isOnPlate(again, '2026-11-15'), true);
  const rolled = rolloverTasks(store.get(), '2026-11-15').find(x=>x.id===t.id);
  assert.equal('notTodayUntil' in rolled, false);
  // a pause in the future survives rollover
  const fut = rolloverTasks({tasks:[task('f',{notTodayUntil:'2026-11-20'})]}, '2026-11-15')[0];
  assert.equal(fut.notTodayUntil, '2026-11-20');
});

test('addDaysLocal crosses month/year and DST', ()=>{
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(addDaysLocal('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysLocal('2026-11-01', 1), '2026-11-02'); // DST end in LA
  assert.equal(addDaysLocal('2026-03-08', 1), '2026-03-09'); // DST start in LA
});

test('an explicit status change ends a not-today pause', ()=>{
  const t = task('x', {notTodayUntil:'2099-01-01'});
  loadState({tasks:[t], checkins:[], onboarded:true, dayConvention:'local'});
  store.updateTask(t.id, {status:'someday'});
  store.updateTask(t.id, {status:'today'});
  assert.equal(store.get().tasks[0].notTodayUntil, undefined);
});

test('load heals backlog / not-today / unknown statuses and missing weights', ()=>{
  const s = loadState({onboarded:true, dayConvention:'local', checkins:[], tasks:[
    {id:'a', name:'old backlog', status:'backlog', category:'home', createdAt:'2025-01-01T00:00:00Z', completedAt:null},
    {id:'b', name:'old not-today', status:'not-today', category:'home', priority:'2', energy:'', capacity:''},
    {id:'c', name:'weird', status:'archived', priority:9, energy:'feet', capacity:7},
  ]});
  const by = Object.fromEntries(s.tasks.map(t=>[t.id,t]));
  assert.equal(by.a.status, 'someday');
  assert.equal(by.b.status, 'today');
  assert.equal(by.c.status, 'someday');
  for(const t of s.tasks){
    assert.ok([1,2,3,4,5].includes(t.priority), t.id+' priority');
    assert.ok(['body','mind','both'].includes(t.energy), t.id+' energy');
    assert.ok(['low','med','high'].includes(t.capacity), t.id+' capacity');
    assert.ok(Array.isArray(t.types) && Array.isArray(t.notes));
  }
  assert.equal(by.b.priority, 2);
  assert.equal(by.c.priority, 3);
});

test('export -> import round trip keeps Someday tasks and the newer fields', ()=>{
  process.env.TZ = 'America/Los_Angeles';
  const state = Object.assign(JSON.parse(JSON.stringify(DEFAULT_STATE)), {
    onboarded:true, lastCheckinDate:'2026-11-14', lastActiveDate:'2026-11-14',
    profile:{name:'T', intention:'go gently', limitFactor:'body'},
    tasks:[
      task('someday dream', {status:'someday', category:'creative', energy:'mind', capacity:'high', priority:4}),
      task('paused', {notTodayUntil:'2026-11-15', puntCount:2, puntLog:['2026-11-14T20:00:00.000Z','2026-11-13T20:00:00.000Z'], rank:0.75, repeatCount:3, minutesGiven:35, staleSnooze:'2026-11-14', topSince:1763000000000, minutesAtTop:10, emotion:'Dread'}),
      task('let go', {status:'done', letGo:true, completedAt:'2026-11-14T22:00:00.000Z'}),
    ],
    checkins:[{date:'2026-11-14', at:'2026-11-14T18:00:00.000Z', energy:6, pain:3, focus:5, mood:7, capacity:'med', focusCategory:'health'}],
    goals:[{id:'g', name:'Goal', why:'w', pct:20, color:'#1D9E75', expanded:true, tasks:['a'], nextTask:{name:'n', category:'health', priority:2}}],
    events:[{t:'2026-11-14T18:00:00.000Z', type:'checkin', level:'med'}],
  });
  const payload = JSON.parse(JSON.stringify({schema:1, exportedAt:new Date().toISOString(), state}));
  const imported = sanitizeState(payload.state);
  assert.deepEqual(imported, JSON.parse(JSON.stringify(state)));
  // and through the store's load path (what the import button does)
  localStorage.setItem('pace.state.v1', JSON.stringify(imported));
  assert.deepEqual(JSON.parse(JSON.stringify(store.load())), JSON.parse(JSON.stringify(state)));
});

test('sanitizeState still rejects bad values', ()=>{
  const out = sanitizeState({tasks:[{id:5, name:7, status:'backlog', category:'<x>', notTodayUntil:'tomorrow', rank:'hi', puntLog:'no', letGo:'yes'}, null],
    goals:[{color:'red" onclick="x', tasks:'no'}], checkins:[{energy:99, capacity:4}]});
  const t = out.tasks[0];
  assert.equal(out.tasks.length, 1);
  assert.equal(t.status, 'someday');
  assert.equal(t.category, 'admin');
  assert.equal(typeof t.id, 'string'); assert.ok(t.id.length > 0);
  assert.equal(t.name, '7');
  assert.ok(!('notTodayUntil' in t) && !('rank' in t) && !('puntLog' in t));
  assert.equal(t.letGo, true);
  assert.equal(out.goals[0].color, '#999999');
  assert.deepEqual(out.goals[0].tasks, []);
  assert.equal(out.checkins[0].energy, 10);
  assert.equal(out.checkins[0].capacity, 'med');
});

test('upgrade day (LA): evening check-in saved under the old UTC rule is not asked again', ()=>{
  // checked in at 17:30 local on the 14th == 01:30Z on the 15th; old app stored '2026-11-15'
  at('America/Los_Angeles', '2026-11-15T04:00:00Z'); // 20:00 local on the 14th
  const s = loadState({onboarded:true, tasks:[], lastCheckinDate:'2026-11-15', lastActiveDate:'2026-11-15',
    checkins:[{date:'2026-11-13', energy:4, pain:4, focus:4, mood:4, capacity:'med'}, {date:'2026-11-15', energy:6, pain:3, focus:5, mood:7, capacity:'med'}],
    events:[{t:'2026-11-15T01:30:00.000Z', type:'checkin', level:'med', energy:6, focus:5, pain:3, mood:7}]});
  assert.equal(s.dayConvention, 'local');
  assert.equal(s.lastCheckinDate, '2026-11-14');
  assert.equal(s.checkins[1].date, '2026-11-14');      // re-dated from its event
  assert.equal(s.checkins[1].at, '2026-11-15T01:30:00.000Z');
  assert.equal(s.checkins[0].date, '2026-11-13');      // no event: left as it was
  assert.equal(s.lastActiveDate, '2026-11-14');        // future date clamped
});

test('upgrade day without an event log: never asks more often than the old app did', ()=>{
  at('America/Los_Angeles', '2026-11-15T04:00:00Z'); // 20:00 local on the 14th
  let s = loadState({onboarded:true, tasks:[], checkins:[], lastCheckinDate:'2026-11-15'});
  assert.equal(s.lastCheckinDate, '2026-11-14');
  // Auckland 06:15 on the 15th: old app stored the UTC date '2026-11-14' for a check-in this morning
  at('Pacific/Auckland', '2026-11-14T17:15:00Z');
  s = loadState({onboarded:true, tasks:[], checkins:[], lastCheckinDate:'2026-11-14'});
  assert.equal(s.lastCheckinDate, '2026-11-15');
  // a genuinely old check-in still means "check in today"
  s = loadState({onboarded:true, tasks:[], checkins:[], lastCheckinDate:'2026-11-10'});
  assert.equal(s.lastCheckinDate, '2026-11-10');
  // already-migrated state is left alone
  s = loadState({onboarded:true, tasks:[], checkins:[], lastCheckinDate:'2026-11-14', dayConvention:'local'});
  assert.equal(s.lastCheckinDate, '2026-11-14');
});

test('Auckland upgrade with event: a check-in yesterday evening is yesterday', ()=>{
  // checked in 20:00 NZDT on the 14th == 07:00Z on the 14th; now 06:15 on the 15th
  at('Pacific/Auckland', '2026-11-14T17:15:00Z');
  const s = loadState({onboarded:true, tasks:[], lastCheckinDate:'2026-11-14',
    checkins:[{date:'2026-11-14', energy:5, pain:5, focus:5, mood:5, capacity:'med'}],
    events:[{t:'2026-11-14T07:00:00.000Z', type:'checkin', energy:5, focus:5, pain:5, mood:5}]});
  assert.equal(s.lastCheckinDate, '2026-11-14');
  assert.notEqual(s.lastCheckinDate, localDateStr()); // so today's check-in is offered
});

test('first run has no goals; sample goals are opt-in and never duplicated', ()=>{
  assert.deepEqual(DEFAULT_STATE.goals, []);
  loadState({onboarded:true, dayConvention:'local', tasks:[], checkins:[], goals:[{id:'mine', name:'Mine', why:'', pct:0, color:'#123456', tasks:[], nextTask:null}]});
  const added = loadSampleData();
  assert.ok(added >= SAMPLE_GOALS.length);
  assert.equal(store.get().goals.length, 1 + SAMPLE_GOALS.length);
  assert.equal(store.get().goals[0].id, 'mine');
  assert.equal(loadSampleData(), 0);
  assert.equal(store.get().goals.length, 1 + SAMPLE_GOALS.length);
});

test('healTask leaves a good task unchanged', ()=>{
  const t = task('fine', {notTodayUntil:'2026-11-15', puntCount:1});
  assert.deepEqual(healTask(JSON.parse(JSON.stringify(t))), JSON.parse(JSON.stringify(t)));
});

test('migrateLegacyDays is a no-op for empty data', ()=>{
  const s = {tasks:[], checkins:[], events:[], lastCheckinDate:null, lastActiveDate:null};
  migrateLegacyDays(s, new Date());
  assert.equal(s.lastCheckinDate, null);
  assert.equal(s.dayConvention, 'local');
});
