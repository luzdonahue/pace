// Owner's rules 3 and 4: avoidance and repeats add weight; repeats are deduped and merged.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankTasks, scoreTask, RANK_WEIGHTS as W } from '../../core-rank.js';

const DAY = '2026-11-14';
const CATS = ['health','selfcare','creative','work','admin','home','social'];
const ctx = (over = {}) => ({ todayStr: DAY, checkin: null, categories: CATS, limitFactor: null, focusCategory: null, flare: false, ...over });
const T = (id, priority, extra = {}) => ({ id, name: id, priority, energy: 'mind', capacity: 'med', category: 'admin', status: 'today', createdAt: '2026-11-01T00:00:00Z', ...extra });
const ids = list => list.map(t => t.id).join('');

/* ---------- rule 3: avoidance ---------- */
test('avoidance: each avoidance moves a task up by AVOID_STEP, counting at most AVOID_MAX', () => {
  assert.equal(W.AVOID_STEP, 0.15);
  assert.equal(W.AVOID_MAX, 4);
  const c = ctx();
  const base = scoreTask(T('a', 3), c);
  assert.equal(base.parts.avoid, 0, 'never avoided: no avoidance part');
  for (let n = 1; n <= 6; n++) {
    const s = scoreTask(T('a', 3, { puntCount: n }), c);
    const want = -W.AVOID_STEP * Math.min(n, W.AVOID_MAX);
    assert.equal(s.parts.avoid, Math.round(want * 1e4) / 1e4, 'avoid part for ' + n);
    assert.ok(s.score < base.score, 'avoided ' + n + 'x sorts earlier than never avoided');
  }
  assert.equal(scoreTask(T('a', 3, { puntCount: 6 }), c).score, scoreTask(T('a', 3, { puntCount: 4 }), c).score, 'capped at AVOID_MAX');
  assert.ok(scoreTask(T('a', 3, { puntCount: 2 }), c).score < scoreTask(T('a', 3, { puntCount: 1 }), c).score, 'in proportion: more avoidances, more weight');
});

test('avoidance: bad stored counts are ignored', () => {
  for (const v of [undefined, null, -3, 'x', NaN]) assert.equal(scoreTask(T('a', 3, { puntCount: v }), ctx()).parts.avoid, 0, String(v));
});

test('avoidance (worked check): more avoidances move a task up within its band and at most one band', () => {
  const c = ctx({ checkin: { date: DAY, energy: 3, focus: 5, pain: 4 } }); // a middle-energy day
  const tasks = [T('p2', 2), T('a3', 3, { createdAt: '2026-11-05T00:00:00Z' }), T('b3', 3), T('c3', 3, { createdAt: '2026-10-01T00:00:00Z' }), T('p4', 4, { capacity: 'low' })];
  const at = n => rankTasks(tasks.map(t => t.id === 'a3' ? { ...t, puntCount: n } : t), c).map(t => t.id).indexOf('a3');
  const pos = [0, 1, 2, 3, 4, 8].map(at);
  for (let i = 1; i < pos.length; i++) assert.ok(pos[i] <= pos[i - 1], 'never moves down as avoidances grow: ' + pos);
  assert.ok(pos[0] > pos[2], 'two avoidances move it ahead of same-band tasks: ' + pos);
  // the guard rail: even avoided many times it never passes a priority-2 task that fits the day as well
  assert.ok(at(50) > rankTasks(tasks, c).map(t => t.id).indexOf('p2'));
  const s = scoreTask({ ...tasks[1], puntCount: 50 }, c);
  assert.ok(Math.abs(s.parts.adjust) < W.ADJ_CAP);
});

test('avoidance: a new day is not an avoidance (rollover leaves the count alone)', async () => {
  const { rolloverTasks } = await import('../../core-logic.js');
  const t = { ...T('a', 3), puntCount: 2, notTodayUntil: DAY };
  const out = rolloverTasks({ tasks: [t, T('b', 3)] }, DAY);
  assert.equal(out[0].puntCount, 2);
  assert.equal(out[1].puntCount, undefined);
});

/* ---------- rule 4: repeats ---------- */
test('repeats: each repeat beyond the first moves a task up by REPEAT_STEP, at most REPEAT_MAX', () => {
  assert.equal(W.REPEAT_STEP, 0.1);
  assert.equal(W.REPEAT_MAX, 3);
  const c = ctx();
  const base = scoreTask(T('a', 1), c);
  assert.equal(base.parts.repeat, 0);
  assert.equal(scoreTask(T('a', 1, { repeatCount: 1 }), c).parts.repeat, 0, 'said once is not a repeat');
  assert.equal(scoreTask(T('a', 1, { repeatCount: 2 }), c).parts.repeat, -0.1);
  assert.equal(scoreTask(T('a', 1, { repeatCount: 4 }), c).parts.repeat, -0.3);
  assert.equal(scoreTask(T('a', 1, { repeatCount: 9 }), c).parts.repeat, -0.3, 'capped');
  // a priority-1 task that keeps coming up still sorts ahead of other priority-1 tasks
  const order = rankTasks([T('older', 1, { createdAt: '2026-10-01T00:00:00Z' }), T('loud', 1, { repeatCount: 3 })], c);
  assert.equal(ids(order), 'loudolder');
});

test('merge arithmetic: priority goes one step past the stronger of the two, never below 1', async () => {
  const { mergePatch } = await import('../../core-match.js');
  const cases = [[3, 3, 2], [3, 1, 1], [1, 3, 1], [2, 4, 1], [4, 2, 1], [5, 5, 4], [3, undefined, 2]];
  for (const [ex, inc, want] of cases) assert.equal(mergePatch(T('e', ex), { priority: inc }, DAY).priority, want, ex + '+' + inc);
});

test('merge arithmetic: counts the repeat, notes it, brings it back, keeps energy and effort', async () => {
  const { mergePatch } = await import('../../core-match.js');
  const ex = T('e', 3, { status: 'someday', notTodayUntil: '2026-11-15', energy: 'body', capacity: 'high', why: 'almost out', notes: ['n1'] });
  const p = mergePatch(ex, { priority: 3, energy: 'mind', capacity: 'low', why: 'pharmacy closes at 6' }, DAY);
  assert.equal(p.repeatCount, 2);
  assert.equal(p.status, 'today', 'Someday comes back to today');
  assert.ok('notTodayUntil' in p && p.notTodayUntil == null, 'ends a not-today pause');
  assert.deepEqual(p.notes, ['n1', 'came up again · ' + DAY, 'pharmacy closes at 6']);
  assert.ok(!('energy' in p) && !('capacity' in p) && !('category' in p) && !('name' in p), 'existing weights kept');
  assert.equal(ex.notes.length, 1, 'does not mutate the task');
  // the same why again, an empty why, or one already in the notes adds nothing more
  for (const why of ['almost out', '  ', '', 'N1']) assert.deepEqual(mergePatch(ex, { why }, DAY).notes, ['n1', 'came up again · ' + DAY], JSON.stringify(why));
  assert.equal(mergePatch(T('e', 2, { repeatCount: 3 }), {}, DAY).repeatCount, 4);
  assert.ok(!('status' in mergePatch(T('e', 2), {}, DAY)), 'a today task keeps its status');
});

/* ---------- one shared matcher ---------- */
const SAME = [
  // must merge
  ['Call the pharmacy about my refill', 'Call pharmacy — refill'],
  ['Water plants', 'water the plants'],
  ['do laundry', 'Do the laundry'],
  ['Pay rent', 'pay the rent'],
  ['Text Sam back', 'text sam back!'],
  ['Clean the kitchen', 'cleaning kitchen'],
  ['Refill my prescriptions', 'refill prescription'],
  ['Pick up the dry cleaning tomorrow', 'Pick up dry cleaning'],
  ["Call mum's doctor about the results", 'call mum’s doctor about results'],
  ['I need to just call the bank today', 'Call the bank'],
  ['Book the dentist for my checkup', 'book dentist checkups']
];
const DIFFERENT = [
  // must not merge: a wrong merge hides a task the user said
  ['Call mum', "Call mum's doctor about the results"],
  ['Email Sam', "Email Sam's boss about the contract"],
  ['Email Sam about the contract', "Email Sam's boss about the contract"],
  ['Pay rent', 'Pay the gas bill'],
  ['Clean the kitchen', 'Clean the bathroom'],
  ['Call the dentist', 'Book the dentist'],
  ['Buy milk', 'Buy milk and eggs'],
  ['Water the plants', 'Water the garden'],
  ['Pay the March bill', 'Pay the April bill'],
  ['Call mum', 'Call dad'],
  ['the', 'a'],
  ['', '']
];
for (const [a, b] of SAME) test('matcher merges: ' + JSON.stringify(a) + ' ~ ' + JSON.stringify(b), async () => {
  const { sameTask, findSameTask } = await import('../../core-match.js');
  assert.ok(sameTask(a, b), 'pair');
  assert.ok(sameTask(b, a), 'pair, either way round');
  assert.equal(findSameTask({ name: a }, [T('x', 3, { name: b })])?.id, 'x');
});
for (const [a, b] of DIFFERENT) test('matcher keeps apart: ' + JSON.stringify(a) + ' / ' + JSON.stringify(b), async () => {
  const { sameTask, findSameTask } = await import('../../core-match.js');
  assert.ok(!sameTask(a, b));
  assert.ok(!sameTask(b, a));
  assert.equal(findSameTask({ name: a }, [T('x', 3, { name: b })]), null);
});

test('matcher: only open tasks are candidates (today, paused, Someday — never done or let go)', async () => {
  const { findSameTask } = await import('../../core-match.js');
  const one = extra => findSameTask({ name: 'water the plants' }, [T('x', 3, { name: 'Water plants', ...extra })]);
  assert.equal(one({})?.id, 'x');
  assert.equal(one({ notTodayUntil: '2026-11-15' })?.id, 'x', 'paused');
  assert.equal(one({ status: 'someday' })?.id, 'x', 'someday');
  assert.equal(one({ status: 'done', completedAt: '2026-11-13T10:00:00Z' }), null, 'done: a new occurrence');
  assert.equal(one({ status: 'done', letGo: true }), null, 'let go');
  assert.equal(findSameTask({ name: 'x' }, null), null);
});

test('matcher: prefers the closest match, then a today task, then the most recent', async () => {
  const { findSameTask } = await import('../../core-match.js');
  const tasks = [
    T('loose', 3, { name: 'Call the bank about the card fee' }),
    T('exact', 3, { name: 'Call the bank about the card', status: 'someday' })
  ];
  assert.equal(findSameTask({ name: 'call bank about card' }, tasks).id, 'exact');
  const twins = [T('old', 3, { name: 'Water plants', status: 'someday', createdAt: '2026-11-10T00:00:00Z' }), T('today', 3, { name: 'water the plants', createdAt: '2026-11-01T00:00:00Z' })];
  assert.equal(findSameTask({ name: 'Water the plants' }, twins).id, 'today');
});
