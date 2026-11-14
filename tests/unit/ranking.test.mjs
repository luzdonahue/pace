import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferWeights, isOnPlate, rankTasks, scoreTask, buildRankCtx, rankNote, dayLevel, nudgeBetween, RANK_WEIGHTS as W } from '../../core-rank.js';

const DAY = '2026-11-14', YESTERDAY = '2026-11-13', TOMORROW = '2026-11-15';
const CATS = ['health','selfcare','creative','work','admin','home','social'];
const T = (id, priority, energy, capacity, category, extra = {}) =>
  ({ id, name: id, priority, energy, capacity, category, status: 'today', createdAt: '2026-11-01T0' + 'ABCDEFGHI'.indexOf(id[0]) + ':00:00Z', ...extra });

/* Fixture: two urgent-ish, three medium, one very urgent. */
const TASKS = [
  T('A', 2, 'body', 'high', 'health'), // deep clean the bathroom
  T('B', 2, 'mind', 'low',  'admin'),  // pay the bill
  T('C', 3, 'mind', 'high', 'work'),   // write the report
  T('D', 3, 'body', 'low',  'home'),   // water the plants
  T('E', 3, 'both', 'med',  'social'), // visit a friend
  T('F', 1, 'mind', 'high', 'admin')   // tax return due
];
const CI = {
  low:  { date: DAY, energy: 2, focus: 3, pain: 6 },
  med:  { date: DAY, energy: 5, focus: 5, pain: 4 },
  high: { date: DAY, energy: 8, focus: 8, pain: 1 },
  pain: { date: DAY, energy: 6, focus: 6, pain: 7 },
  fog:  { date: DAY, energy: 6, focus: 3, pain: 2 }
};
const ctx = (over = {}) => ({ todayStr: DAY, checkin: null, categories: CATS, limitFactor: null, focusCategory: null, flare: false, ...over });
const ids = list => list.map(t => t.id).join('');

/* ---------- the scenario table ---------- */
const SCENARIOS = [
  // name,                       ctx overrides,                               expected order
  ['no check-in, no challenge',  {},                                          'FABCDE'],
  ['high-capacity day',          { checkin: CI.high },                        'FABCDE'],
  ['high day + body challenge',  { checkin: CI.high, limitFactor: 'body' },   'FABCDE'],
  ['medium day',                 { checkin: CI.med },                         'FBADEC'],
  ['low day',                    { checkin: CI.low },                         'FBADEC'],
  ['high pain',                  { checkin: CI.pain },                        'FBAEDC'],
  ['high pain + body challenge', { checkin: CI.pain, limitFactor: 'body' },   'FBAECD'],
  ['low focus',                  { checkin: CI.fog },                         'FABDEC'],
  ['no check-in, body challenge',{ limitFactor: 'body' },                     'FBACED'],
  ['no check-in, mind challenge',{ limitFactor: 'mind' },                     'FABDCE'],
  ['yesterday\'s low check-in',  { checkin: { ...CI.low, date: YESTERDAY } }, 'FABCDE']
];
for (const [name, over, expected] of SCENARIOS) {
  test('order: ' + name, () => {
    assert.equal(ids(rankTasks(TASKS, ctx(over))), expected);
  });
}

test('capacity level uses the calcCapacity formula', () => {
  assert.equal(dayLevel(CI.low), 'low');
  assert.equal(dayLevel(CI.med), 'med');
  assert.equal(dayLevel(CI.high), 'high');
  assert.equal(dayLevel({ energy: 7, focus: 7, pain: 3 }), 'high'); // avg exactly 7
  assert.equal(dayLevel({ energy: 4, focus: 4, pain: 6 }), 'med');  // avg exactly 4
  assert.equal(dayLevel(null), null);
});

test('effort fit: over-capacity moves down per step; fits move up on low/med days; nothing on high days', () => {
  const lowDay = { date: DAY, energy: 0, focus: 5, pain: 10 }; // avg 1.67 -> low
  const p = (cap, ci) => scoreTask(T('X', 3, 'both', cap, 'health'), ctx({ checkin: ci })).parts.effort;
  assert.equal(p('high', lowDay), 2 * W.EFFORT_OVER_STEP);
  assert.equal(p('med', lowDay), W.EFFORT_OVER_STEP);
  assert.equal(p('low', lowDay), -W.EFFORT_FITS);
  assert.equal(p('high', CI.med), W.EFFORT_OVER_STEP);
  assert.equal(p('med', CI.med), -W.EFFORT_FITS);
  assert.equal(p('low', CI.med), -W.EFFORT_FITS);
  for (const cap of ['low', 'med', 'high']) assert.equal(p(cap, CI.high), 0);
  assert.equal(p('high', null), 0); // no check-in, no effort fit
});

test('energy-type fit: pain high, focus low, both', () => {
  const e = (energy, ci, lf = null) => scoreTask(T('X', 3, energy, 'low', 'health'), ctx({ checkin: ci, limitFactor: lf })).parts.energy;
  // pain high only
  assert.ok(e('body', CI.pain) > 0 && e('mind', CI.pain) < 0 && e('both', CI.pain) > 0);
  assert.ok(e('both', CI.pain) < e('body', CI.pain), "'both' moves down only slightly");
  // focus low only
  assert.ok(e('mind', CI.fog) > 0 && e('body', CI.fog) < 0 && e('both', CI.fog) > 0);
  // neither limiting
  for (const en of ['body', 'mind', 'both']) assert.equal(e(en, CI.high), 0);
  // standing challenge alone = same idea, lower strength
  assert.equal(e('body', null, 'body'), W.LIMIT_ALONE * W.ENERGY_HIT);
  assert.ok(e('body', null, 'body') < e('body', CI.pain));
  assert.equal(e('mind', null, 'mind'), W.LIMIT_ALONE * W.ENERGY_HIT);
  assert.ok(e('both', null, 'both') > 0);
  // with a check-in the challenge reinforces a matching limiting side slightly...
  assert.ok(e('body', CI.pain, 'body') > e('body', CI.pain));
  assert.ok(e('body', CI.pain, 'body') < e('body', CI.pain) * 1.5);
  // ...and does nothing on a day where that side is fine
  assert.equal(e('body', CI.high, 'body'), 0);
});

test('focus category bonus and category-order nudge keep their old values', () => {
  const s = scoreTask(T('X', 3, 'both', 'med', 'work'), ctx({ focusCategory: 'work' }));
  assert.equal(s.parts.focus, -0.6);
  assert.equal(s.parts.category, 0.12);
  assert.equal(s.score, 3 - 0.6 + 0.12);
  const unknown = scoreTask(T('X', 3, 'both', 'med', 'zzz'), ctx());
  assert.equal(unknown.parts.category, 0.04 * CATS.length);
});

test('no check-in and no challenge reduces exactly to the old priority + focus + category order', () => {
  const rnd = mulberry(7);
  for (let n = 0; n < 200; n++) {
    const tasks = randomTasks(rnd, 12);
    const focusCategory = rnd() < 0.5 ? CATS[Math.floor(rnd() * 7)] : null;
    const old = tasks.slice().sort((a, b) => {
      const ap = a.priority - (focusCategory && a.category === focusCategory ? 0.6 : 0) + CATS.indexOf(a.category) * 0.04;
      const bp = b.priority - (focusCategory && b.category === focusCategory ? 0.6 : 0) + CATS.indexOf(b.category) * 0.04;
      if (Math.abs(ap - bp) > 1e-9) return ap - bp;
      if ((a.rank || 0) !== (b.rank || 0)) return (a.rank || 0) - (b.rank || 0);
      return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : (a.id < b.id ? -1 : 1);
    });
    assert.equal(ids(rankTasks(tasks, ctx({ focusCategory }))), ids(old));
  }
});

test('guard rail: a task never crosses more than one priority band, whatever the day', () => {
  const rnd = mulberry(42);
  for (let n = 0; n < 300; n++) {
    const tasks = randomTasks(rnd, 10);
    const c = ctx({
      checkin: rnd() < 0.8 ? { date: DAY, energy: Math.floor(rnd() * 11), focus: Math.floor(rnd() * 11), pain: Math.floor(rnd() * 11) } : null,
      limitFactor: [null, 'body', 'mind', 'both'][Math.floor(rnd() * 4)],
      focusCategory: rnd() < 0.5 ? CATS[Math.floor(rnd() * 7)] : null
    });
    const order = rankTasks(tasks, c);
    for (let i = 0; i < order.length; i++) for (let j = i + 1; j < order.length; j++) {
      assert.ok(order[j].priority - order[i].priority > -2,
        `p${order[i].priority} ${order[i].id} placed above p${order[j].priority} ${order[j].id}`);
    }
    for (const t of tasks) assert.ok(Math.abs(scoreTask(t, c).parts.adjust) < W.ADJ_CAP);
  }
});

test('guard rail: an urgent hard task stays above a medium easy task on the worst day', () => {
  const urgentHard = T('U', 1, 'both', 'high', 'social');
  const mediumEasy = T('M', 3, 'mind', 'low', 'health');
  const worst = { date: DAY, energy: 0, focus: 0, pain: 10 };
  const order = rankTasks([mediumEasy, urgentHard], ctx({ checkin: worst, limitFactor: 'both', focusCategory: 'health' }));
  assert.equal(ids(order), 'UM');
  // but it may drop below an easy task from the next band
  const highEasy = T('H', 2, 'mind', 'low', 'health');
  assert.equal(ids(rankTasks([urgentHard, highEasy], ctx({ checkin: worst, focusCategory: 'health' }))), 'HU');
});

test('big adjustments keep their order inside the cap', () => {
  const c = ctx({ checkin: CI.low });
  const e = scoreTask(TASKS[4], c), cc = scoreTask(TASKS[2], c); // E both/med, C mind/high on a low day
  assert.ok(e.score < cc.score);
  assert.ok(cc.parts.adjust < W.ADJ_CAP);
});

test('determinism: shuffled input always gives the same order', () => {
  const rnd = mulberry(3);
  const tasks = randomTasks(rnd, 15).concat([T('G', 3, 'both', 'med', 'admin'), T('H', 3, 'both', 'med', 'admin', { createdAt: '2026-11-01T06:00:00Z' })]);
  for (const over of [{}, { checkin: CI.low }, { checkin: CI.pain, limitFactor: 'mind' }]) {
    const want = ids(rankTasks(tasks, ctx(over)));
    for (let k = 0; k < 100; k++) assert.equal(ids(rankTasks(shuffle(tasks.slice(), rnd), ctx(over))), want);
  }
});

test('ties resolve by manual rank, then createdAt, then id', () => {
  const a = T('a', 3, 'both', 'med', 'admin', { createdAt: '2026-11-02', rank: 1 });
  const b = T('b', 3, 'both', 'med', 'admin', { createdAt: '2026-11-03', rank: 0 });
  const c = T('c', 3, 'both', 'med', 'admin', { createdAt: '2026-11-01', rank: 1 });
  const d = T('d', 3, 'both', 'med', 'admin', { createdAt: '2026-11-01', rank: 1 });
  assert.equal(ids(rankTasks([a, b, d, c], ctx())), 'bcda');
});

test('rankTasks filters: status, notTodayUntil, flare', () => {
  const tasks = [
    T('A', 1, 'both', 'med', 'admin'),
    T('B', 3, 'both', 'med', 'admin'),
    T('C', 2, 'both', 'med', 'admin', { notTodayUntil: TOMORROW }),
    T('D', 2, 'both', 'med', 'admin', { notTodayUntil: DAY }),       // until today = back today
    T('E', 2, 'both', 'med', 'admin', { notTodayUntil: YESTERDAY }),
    T('F', 1, 'both', 'med', 'admin', { status: 'someday' }),
    T('G', 1, 'both', 'med', 'admin', { status: 'done' })
  ];
  assert.equal(ids(rankTasks(tasks, ctx())), 'ADEB');
  assert.equal(ids(rankTasks(tasks, ctx({ flare: true }))), 'ADE');
  assert.equal(isOnPlate(tasks[2], DAY), false);
  assert.equal(isOnPlate(tasks[2], TOMORROW), true);
  assert.equal(rankTasks(null, ctx()).length, 0);
  const input = tasks.slice(); rankTasks(tasks, ctx({ checkin: CI.low }));
  assert.deepEqual(tasks, input, 'input array untouched');
});

test('buildRankCtx: only a check-in dated today counts; yesterday\'s is ignored', () => {
  const state = {
    tasks: TASKS, categories: CATS, profile: { limitFactor: 'mind' }, prefs: { flare: false },
    checkins: [{ ...CI.high, date: DAY, focusCategory: 'work' }, { ...CI.low, date: YESTERDAY, focusCategory: 'home' }]
  };
  // last entry is yesterday's (e.g. out of order); today's one is found
  let c = buildRankCtx(state, DAY);
  assert.equal(c.checkin.energy, 8);
  assert.equal(c.focusCategory, 'work');
  assert.equal(c.limitFactor, 'mind');
  // the next day: no check-in yet -> nothing from yesterday drives the order
  c = buildRankCtx({ ...state, checkins: [{ ...CI.low, date: YESTERDAY, focusCategory: 'home' }] }, DAY);
  assert.equal(c.checkin, null);
  assert.equal(c.focusCategory, null);
  assert.equal(ids(rankTasks(TASKS, c)), ids(rankTasks(TASKS, ctx({ limitFactor: 'mind' }))));
  assert.equal(rankNote(c), '');
  // junk challenge, missing fields
  c = buildRankCtx({ tasks: [], profile: { limitFactor: 'tired' } }, DAY);
  assert.equal(c.limitFactor, null);
  assert.deepEqual(c.categories, CATS);
  assert.equal(c.flare, false);
  assert.equal(buildRankCtx({ prefs: { flare: true } }, DAY).flare, true);
});

test('rankNote: one gentle line only when today\'s check-in shapes the order', () => {
  assert.equal(rankNote(ctx()), '');
  assert.equal(rankNote(ctx({ checkin: CI.high })), '');
  assert.match(rankNote(ctx({ checkin: CI.low })), /^Low-energy day/);
  assert.match(rankNote(ctx({ checkin: CI.pain })), /body/);
  assert.match(rankNote(ctx({ checkin: CI.fog })), /^Foggy day/);
  assert.match(rankNote(ctx({ checkin: CI.med })), /\S/);
  assert.equal(rankNote(ctx({ checkin: { ...CI.low, date: YESTERDAY } })), '');
});

test('nudgeBetween places a task between its new neighbours in the shared order', () => {
  const c = ctx({ checkin: CI.med });
  const band = rankTasks(TASKS, c).filter(t => t.priority === 3); // D E C
  assert.equal(ids(band), 'DEC');
  // move C to the top of its band
  const nudge = nudgeBetween(band[2], 3, null, band[0], c);
  const moved = TASKS.map(t => t.id === 'C' ? { ...t, nudge } : t);
  assert.equal(ids(rankTasks(moved, c).filter(t => t.priority === 3)), 'CDE');
  // move D between E and C
  const n2 = nudgeBetween(band[0], 3, band[1], band[2], c);
  const moved2 = TASKS.map(t => t.id === 'D' ? { ...t, nudge: n2 } : t);
  assert.equal(ids(rankTasks(moved2, c).filter(t => t.priority === 3)), 'EDC');
  assert.equal(nudgeBetween(band[0], 3, null, null, c), 0);
});

const WEIGHT_CASES = [
  ['Call the pharmacy ASAP',                  { priority: 1, energy: 'mind', capacity: 'low' }],
  ['Overdue: renew passport',                 { priority: 1 }],
  ['Pay the electricity bill by Friday',      { priority: 2, energy: 'mind', capacity: 'low' }],
  ['really need to do laundry tonight',       { priority: 2, energy: 'body' }],
  ['Book dentist appointment tomorrow',       { priority: 2, capacity: 'low' }],
  ['Water the plants',                        { priority: 3, energy: 'body', capacity: 'low' }],
  ['Finish the client report',                { priority: 3, energy: 'mind', capacity: 'high' }],
  ['Deep clean the kitchen someday',          { priority: 4, energy: 'body', capacity: 'high' }],
  ['Do my taxes, no rush',                    { priority: 4, energy: 'mind', capacity: 'high' }],
  ['maybe someday learn guitar',              { priority: 5 }],
  ['Sort out the garage eventually whenever', { priority: 5, capacity: 'high' }],
  ['',                                        { priority: 3, energy: 'both', capacity: 'med' }],
  ['go to the post office and email Sam',     { energy: 'both' }]
];
for (const [text, want] of WEIGHT_CASES) {
  test('inferWeights: ' + JSON.stringify(text), () => {
    const got = inferWeights(text);
    for (const k of Object.keys(want)) assert.equal(got[k], want[k], k);
    assert.ok(got.priority >= 1 && got.priority <= 5);
    assert.ok(['body', 'mind', 'both'].includes(got.energy));
    assert.ok(['low', 'med', 'high'].includes(got.capacity));
  });
}
test('inferWeights tolerates non-strings', () => {
  assert.deepEqual(inferWeights(null), { priority: 3, energy: 'both', capacity: 'med' });
});

/* ---------- helpers ---------- */
function mulberry(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function pick(rnd, arr) { return arr[Math.floor(rnd() * arr.length)]; }
function randomTasks(rnd, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({
    id: 't' + i + Math.floor(rnd() * 1e6).toString(36), name: 'x', status: 'today',
    priority: 1 + Math.floor(rnd() * 5), energy: pick(rnd, ['body', 'mind', 'both']), capacity: pick(rnd, ['low', 'med', 'high']),
    category: pick(rnd, CATS), rank: rnd() < 0.3 ? Math.floor(rnd() * 3) : undefined,
    createdAt: '2026-11-0' + (1 + Math.floor(rnd() * 9)) + 'T00:00:00Z'
  });
  return out;
}
function shuffle(a, rnd) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
