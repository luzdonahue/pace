import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferWeights, isOnPlate, rankTasks, scoreTask, buildRankCtx, rankNote, dayLevel, placeInBand, RANK_WEIGHTS as W } from '../../core-rank.js';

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
  const e = (energy, ci, lf = null) => scoreTask(T('X', 3, energy, 'low', 'admin'), // admin: low-effort health/self-care is the pain-day exception (weighting.test)
     ctx({ checkin: ci, limitFactor: lf })).parts.energy;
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

test('no check-in and no challenge reduces exactly to the old priority + focus + category order (old ranks without a day are ignored)', () => {
  const rnd = mulberry(7);
  for (let n = 0; n < 200; n++) {
    const tasks = randomTasks(rnd, 12);
    const focusCategory = rnd() < 0.5 ? CATS[Math.floor(rnd() * 7)] : null;
    const old = tasks.slice().sort((a, b) => {
      const ap = a.priority - (focusCategory && a.category === focusCategory ? 0.6 : 0) + CATS.indexOf(a.category) * 0.04;
      const bp = b.priority - (focusCategory && b.category === focusCategory ? 0.6 : 0) + CATS.indexOf(b.category) * 0.04;
      if (Math.abs(ap - bp) > 1e-9) return ap - bp;
      return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : (a.id < b.id ? -1 : 1);
    });
    assert.equal(ids(rankTasks(tasks, ctx({ focusCategory }))), ids(old));
  }
});

test('guard rail: a task never crosses more than one priority band, whatever the day, the manual moves, the saved nudges, avoidances or repeats', () => {
  const rnd = mulberry(42);
  for (let n = 0; n < 300; n++) {
    const tasks = randomTasks(rnd, 10).map(t => {
      if (rnd() < 0.5) t.nudge = (rnd() * 8 - 4);                                 // old saved nudges, any size
      if (rnd() < 0.4) { t.rank = Math.floor(rnd() * 10); t.rankDay = rnd() < 0.7 ? DAY : YESTERDAY; }
      if (rnd() < 0.3) { t.groupId = 'g' + Math.floor(rnd() * 2); t.groupSeq = Math.floor(rnd() * 5); }
      if (rnd() < 0.5) t.puntCount = Math.floor(rnd() * 12);                     // avoided, up to far past AVOID_MAX
      if (rnd() < 0.5) t.repeatCount = Math.floor(rnd() * 12);                   // said again, up to far past REPEAT_MAX
      return t;
    });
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
    // final placement: the k-th position carries the k-th best score; whoever sits
    // there must be within reach of it from their own band
    const slots = order.map(t => scoreTask(t, c).score).sort((a, b) => a - b);
    order.forEach((t, k) => assert.ok(Math.abs(slots[k] - t.priority) < W.ADJ_CAP,
      `p${t.priority} ${t.id} sits on score ${slots[k]}`));
    // and arranging only ever swaps tasks of the same priority
    const plain = rankTasks(tasks.map(t => ({ ...t, rank: undefined, rankDay: undefined, groupId: undefined, groupSeq: undefined })), c);
    assert.deepEqual(order.map(t => t.priority), plain.map(t => t.priority));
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

test('ties resolve by today\'s manual rank, then createdAt, then id', () => {
  const a = T('a', 3, 'both', 'med', 'admin', { createdAt: '2026-11-02', rank: 1, rankDay: DAY });
  const b = T('b', 3, 'both', 'med', 'admin', { createdAt: '2026-11-03', rank: 0, rankDay: DAY });
  const c = T('c', 3, 'both', 'med', 'admin', { createdAt: '2026-11-01', rank: 1, rankDay: DAY });
  const d = T('d', 3, 'both', 'med', 'admin', { createdAt: '2026-11-01', rank: 1, rankDay: DAY });
  assert.equal(ids(rankTasks([a, b, d, c], ctx())), 'bcda');
  // yesterday's manual ranks no longer count: oldest first
  const old = [a, b, c, d].map(t => ({ ...t, rankDay: YESTERDAY }));
  assert.equal(ids(rankTasks(old, ctx())), 'cdab');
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

test('placeInBand: a manual move arranges the task among its own band, today only', () => {
  const c = ctx({ checkin: CI.med });
  const visual = () => { const r = rankTasks(TASKS, c); return [1, 2, 3, 4, 5].flatMap(p => r.filter(t => t.priority === p)); };
  assert.equal(ids(visual()), 'FBADEC');
  const apply = (tasks, placed) => tasks.map(t => t.id in placed.ranks ? { ...t, rank: placed.ranks[t.id], rankDay: DAY } : t);
  // move C to the top of band 3 (index 3 of the order without C)
  let placed = placeInBand(visual(), 'C', 3, 3);
  assert.deepEqual(placed, { priority: 3, ranks: { C: 0, D: 1, E: 2 } });
  let moved = apply(TASKS, placed);
  assert.equal(ids(rankTasks(moved, c).filter(t => t.priority === 3)), 'CDE');
  // the bands keep their seats: the p3 set takes exactly the positions p3 had before
  assert.deepEqual(rankTasks(moved, c).map(t => t.priority), rankTasks(TASKS, c).map(t => t.priority));
  // the next day the manual order is gone and the day's own order shows
  assert.equal(ids(rankTasks(moved, { ...c, todayStr: TOMORROW, checkin: null })), ids(rankTasks(TASKS, { ...c, todayStr: TOMORROW, checkin: null })));
  // an unknown task: nothing to do
  assert.equal(placeInBand(visual(), 'nope', 0, 3), null);
  // stepping into the band above lands at its end and only that band is numbered
  placed = placeInBand(visual(), 'D', 3, 2);
  assert.deepEqual(placed, { priority: 2, ranks: { B: 0, A: 1, D: 2 } });
});

test('reviewer scenario: a manual move on a hard day never buries an urgent task on a later day', () => {
  const mk = (id, p, cap, en, cat, cr) => ({ id, name: id, priority: p, capacity: cap, energy: en, category: cat, status: 'today', createdAt: cr });
  const A = mk('A', 3, 'high', 'body', 'social', '2026-11-01'), B = mk('B', 3, 'low', 'mind', 'health', '2026-11-02');
  const day1 = { todayStr: YESTERDAY, checkin: { date: YESTERDAY, energy: 2, focus: 6, pain: 8 }, categories: CATS, focusCategory: 'health' };
  // day 1: the person moves A to the top of the medium band in the list view
  const v1 = rankTasks([A, B], day1);
  assert.equal(ids(v1), 'BA');
  const placed = placeInBand(v1, 'A', 0, 3);
  const A1 = { ...A, rank: placed.ranks.A, rankDay: YESTERDAY, nudge: -1.84 }, B1 = { ...B, rank: placed.ranks.B, rankDay: YESTERDAY };
  assert.equal(ids(rankTasks([A1, B1], day1)), 'AB', 'the move holds on its own day');
  // day 2: a foggy day and an urgent mind-heavy task
  const U = mk('U', 1, 'high', 'mind', 'social', '2026-11-03');
  const day2 = { todayStr: DAY, checkin: { date: DAY, energy: 3, focus: 2, pain: 1 }, categories: CATS };
  const order = rankTasks([U, A1, B1], day2);
  assert.equal(order[0].id, 'U', 'urgent task first');
  for (const t of [U, A1, B1]) assert.ok(Math.abs(scoreTask(t, day2).score - t.priority) < W.ADJ_CAP);
  // even if the move had been made today, the urgent task stays first
  const A2 = { ...A1, rankDay: DAY }, B2 = { ...B1, rankDay: DAY };
  assert.equal(ids(rankTasks([U, A2, B2], day2)), 'UAB');
});

/* ---------- breakdown steps keep their order ---------- */
test('breakdown steps keep their sequence within the positions the group holds', () => {
  const painDay = ctx({ checkin: CI.pain });   // body tasks are harder today
  const step = (id, seq, energy, capacity, extra = {}) => T(id, 3, energy, capacity, 'home', { groupId: 'g1', groupSeq: seq, ...extra });
  // step 1 is body work (moves down today), step 3 is a quick mind task (moves up)
  const S1 = step('S1', 0, 'body', 'med'), S2 = step('S2', 1, 'both', 'med'), S3 = step('S3', 2, 'mind', 'low');
  const other = [T('A', 2, 'mind', 'low', 'admin'), T('B', 3, 'both', 'med', 'work'), T('C', 4, 'mind', 'low', 'admin')];
  const all = [S3, other[0], S1, other[2], S2, other[1]];
  const plain = rankTasks(all.map(t => ({ ...t, groupId: undefined, groupSeq: undefined })), painDay);
  assert.ok(plain.indexOf(plain.find(t => t.id === 'S3')) < plain.indexOf(plain.find(t => t.id === 'S1')), 'without grouping step 3 would come first');
  const order = rankTasks(all, painDay);
  const pos = id => order.findIndex(t => t.id === id);
  assert.ok(pos('S1') < pos('S2') && pos('S2') < pos('S3'), 'steps in sequence: ' + ids(order));
  // score decides WHICH slots the group gets: the same slots as without grouping
  const slotsOf = list => list.map((t, i) => t.id.startsWith('S') ? i : -1).filter(i => i >= 0).join();
  assert.equal(slotsOf(order), slotsOf(plain));
  // everyone else is where they would be anyway
  order.forEach((t, i) => { if (!t.id.startsWith('S')) assert.equal(plain[i].id, t.id); });
  // a finished or snoozed member drops out; the rest keep their order
  const rest = rankTasks([{ ...S1, status: 'done' }, S2, { ...S3 }, step('S4', 3, 'mind', 'low', { notTodayUntil: TOMORROW })], painDay);
  assert.equal(ids(rest), 'S2S3');
  // deterministic under shuffling
  const rnd = mulberry(11);
  for (let k = 0; k < 50; k++) assert.equal(ids(rankTasks(shuffle(all.slice(), rnd), painDay)), ids(order));
});

test('breakdown steps: only steps of the same priority are sequenced, and two breakdowns stay separate', () => {
  const c = ctx({ checkin: CI.low });
  const g = (id, gid, seq, p, en, cap) => T(id, p, en, cap, 'home', { groupId: gid, groupSeq: seq });
  // the person raised step 2 to urgent: it leaves the sequence rather than drag step 1 into band 1
  const tasks = [g('S1', 'a', 0, 3, 'body', 'high'), g('S2', 'a', 1, 1, 'mind', 'low'), g('S3', 'a', 2, 3, 'mind', 'low'),
                 g('X1', 'b', 0, 3, 'body', 'high'), g('X2', 'b', 1, 3, 'mind', 'low')];
  const order = rankTasks(tasks, c);
  assert.equal(order[0].id, 'S2', 'the urgent step leads');
  const pos = id => order.findIndex(t => t.id === id);
  assert.ok(pos('S1') < pos('S3') && pos('X1') < pos('X2'), ids(order));
  const slots = order.map(t => scoreTask(t, c).score).sort((a, b) => a - b);
  order.forEach((t, k) => assert.ok(Math.abs(slots[k] - t.priority) < W.ADJ_CAP));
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
