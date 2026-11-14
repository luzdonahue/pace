// Seams found in integration QA (offline parser ↔ inferWeights).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const L = await import('../../core-logic.js');
const byName = t => Object.fromEntries(L.parseDump(t).map(x => [x.name, x]));

test('offline parser: urgency said around the task reaches its priority', () => {
  const r = byName('I really need to call the pharmacy. pay the rent because it is due tomorrow. water the plants');
  assert.ok(r['Call the pharmacy'].priority <= 2, 'lead-in "really need to" counts');
  assert.ok(r['Pay the rent'].priority <= 2, 'a "because … due tomorrow" reason counts');
  assert.equal(r['Water the plants'].priority, 3, 'plain to-do stays ordinary');
});

test('offline parser: a hedge before a new action belongs to that action', () => {
  const r = L.parseDump("clean the kitchen it's a disaster and maybe at some point look into a budgeting app");
  assert.deepEqual(r.map(x => x.name), ["Clean the kitchen it's a disaster", 'Look into a budgeting app']);
  assert.equal(r[0].priority, 3);
  assert.ok(r[1].priority >= 4);
});

test('offline parser: "deep clean" is one action', () => {
  const r = L.parseDump('I should deep clean the kitchen and text mum back');
  assert.deepEqual(r.map(x => x.name), ['Deep clean the kitchen', 'Text mum back']);
  assert.equal(r[0].capacity, 'high');
});
