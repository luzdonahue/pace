// Browser test: one ranking everywhere. Seeds tasks + a low-energy check-in and checks the
// mosaic, list view (within bands) and swipe-sort queue agree; drawer effort edits re-rank;
// tile size follows priority; manual list moves persist; quick-add infers weights.
process.env.TZ = 'UTC'; // keep the test's "today" and the app's in step on any machine
import { serve, launch, openApp, makeState, makeTask, localDate } from '../helpers.mjs';

let failures = 0;
function check(cond, msg){ if(cond){ console.log('  ok   ' + msg); } else { failures++; console.log('  FAIL ' + msg); } }
function eq(a, b, msg){ check(a === b, msg + (a === b ? '' : `  (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)); }

const today = localDate();
const yesterday = localDate(new Date(Date.now() - 86400000));
const ts = i => `2026-11-01T0${i}:00:00.000Z`;
const TASKS = [
  makeTask('Deep clean bathroom', { id: 'A', priority: 2, energy: 'body', capacity: 'high', category: 'health', createdAt: ts(1) }),
  makeTask('Pay the bill',        { id: 'B', priority: 2, energy: 'mind', capacity: 'low',  category: 'admin',  createdAt: ts(2) }),
  makeTask('Write the report',    { id: 'C', priority: 3, energy: 'mind', capacity: 'high', category: 'work',   createdAt: ts(3) }),
  makeTask('Water the plants',    { id: 'D', priority: 3, energy: 'body', capacity: 'low',  category: 'home',   createdAt: ts(4) }),
  makeTask('Visit Sam',           { id: 'E', priority: 3, energy: 'both', capacity: 'med',  category: 'social', createdAt: ts(5) }),
  makeTask('Tax return',          { id: 'F', priority: 1, energy: 'mind', capacity: 'high', category: 'admin',  createdAt: ts(6) }),
  makeTask('Snoozed thing',       { id: 'S', priority: 1, energy: 'both', capacity: 'low',  category: 'admin',  createdAt: ts(7), notTodayUntil: '2999-01-01' })
];
const LOW_CI = { date: today, energy: 2, focus: 3, pain: 6, mood: 5, capacity: 'low', focusCategory: null };

const mosaicOrder = page => page.evaluate(() =>
  [...document.querySelectorAll('#today-tiles .tile, #today-backlog-tiles .bk2-tile')].map(e => e.dataset.taskId).join(''));
const listOrder = page => page.evaluate(() =>
  [...document.querySelectorAll('#today-list-view .tl-row')].map(e => e.dataset.taskId).join(''));
const listBands = page => page.evaluate(() =>
  [...document.querySelectorAll('#today-list-view .tl-band')].map(b => [...b.querySelectorAll('.tl-row')].map(r => r.dataset.taskId).join('')).join('|'));
const stored = (page, id) => page.evaluate(id => JSON.parse(localStorage.getItem('pace.state.v1')).tasks.find(t => t.id === id), id);

async function sortQueue(page){
  await page.click('.tabbar [data-tab="sort"] >> nth=0');
  const seen = [];
  for(let i = 0; i < 20; i++){
    const name = await page.evaluate(() => { const c = document.querySelector('#sort-stage .sort-card.front .sc-name'); return c ? c.textContent : null; });
    if(!name) break;
    seen.push(name);
    await page.click('#sort-skip');
  }
  return seen.map(n => TASKS.find(t => t.name === n).id).join('');
}

const srv = await serve();
const browser = await launch();
try {
  console.log('== consistency on a low-energy day');
  const state = makeState({ tasks: TASKS.map(t => ({ ...t })), checkins: [LOW_CI], profile: { name: 'T', intention: '' } });
  const { page, errors, ctx } = await openApp(browser, srv.url, { state, context: { timezoneId: 'UTC' } });
  await page.evaluate(() => window.Pace.showScreen('today'));

  const expected = 'FBADEC';
  eq(await mosaicOrder(page), expected, 'mosaic + tray order follows the score');
  eq(await page.evaluate(() => document.querySelectorAll('#today-tiles .tile').length), 2, 'low day shows 2 tiles');
  eq(await page.textContent('#today-open-count'), '6 open', 'open count skips the snoozed task');
  eq((await page.textContent('#strip-rank-note')).trim(), 'Low-energy day — lighter things first.', 'strip says why the order changed');
  check(await page.isVisible('#strip-rank-note'), 'strip line is visible');

  // tile size = priority weight
  const sizes = await page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile')].map(e => e.dataset.taskId + ':' + [...e.classList].find(c => c.startsWith('s-'))).join(' '));
  eq(sizes, 'F:s-hero B:s-lg', 'tile size classes follow priority');
  check(await page.evaluate(() => !!document.querySelector('#today-tiles .tile:first-child .tile-timer-pill')), 'first tile keeps the timer pill');

  // list view: bands by priority, ranked inside each band
  await page.click('#today-view-toggle');
  eq(await listBands(page), 'F|BA|DEC||', 'list view: same order within each band');

  // swipe-sort queue
  eq(await sortQueue(page), expected, 'swipe-sort queue uses the same order');
  await page.evaluate(() => window.Pace.showScreen('today'));

  console.log('== drawer edit re-ranks immediately');
  await page.click('#today-view-toggle'); // back to mosaic
  await page.click('#today-backlog-tiles [data-task-id="C"]');
  await page.click('#drawer [data-cap="low"]');
  eq((await stored(page, 'C')).capacity, 'low', 'effort saved');
  eq(await mosaicOrder(page), 'FBACDE', 'mosaic re-ordered with the drawer still open');
  await page.click('#drawer [data-energy="both"]'); // both sides limiting today: 'both' costs a little more
  eq(await mosaicOrder(page), 'FBADCE', 'energy change re-orders too');
  await page.click('#drawer [data-energy="mind"]');
  await page.click('#dr-close');

  console.log('== manual moves in the list persist and are shared');
  await page.click('#today-view-toggle');
  eq(await listBands(page), 'F|BA|CDE||', 'list before move');
  await page.click('#today-list-view .tl-row[data-task-id="E"] [data-dir="up"]');
  eq(await listBands(page), 'F|BA|CED||', 'E moved up one inside its band');
  await page.click('#today-list-view .tl-row[data-task-id="C"] [data-dir="up"]');
  eq(await listBands(page), 'F|BAC|ED||', 'top of band + up = joins the band above at its end');
  eq((await stored(page, 'C')).priority, 2, 'priority changed by the band move');
  await page.click('#today-list-view .tl-row[data-task-id="C"] [data-dir="down"]');
  eq(await listBands(page), 'F|BA|CED||', 'and back down');
  // drag D onto B: D takes B's place and band
  const from = await page.locator('#today-list-view .tl-row[data-task-id="D"] .tl-name').boundingBox();
  const to = await page.locator('#today-list-view .tl-row[data-task-id="B"]').boundingBox();
  await page.mouse.move(from.x + 5, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 5, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  eq(await listBands(page), 'F|DBA|CE||', 'drag places D before B in band 2');
  await page.reload();
  await page.waitForFunction(() => window.Pace && document.querySelector('[data-screen].active'));
  await page.evaluate(() => window.Pace.showScreen('today'));
  eq(await listBands(page), 'F|DBA|CE||', 'manual order survives a reload');
  eq(await sortQueue(page), 'FDBACE', 'sort queue honours the manual order');
  await page.evaluate(() => window.Pace.showScreen('today'));
  await page.click('#today-view-toggle'); // mosaic
  eq(await mosaicOrder(page), 'FDBACE', 'mosaic shows the same manual order');
  check(!('nudge' in await stored(page, 'D')), 'a manual move saves no score nudge');
  eq((await stored(page, 'D')).rankDay, today, 'the manual order is dated today');
  // a priority change from the drawer ends the manual order for that task
  await page.click('#today-tiles [data-task-id="D"], #today-backlog-tiles [data-task-id="D"]');
  await page.click('#drawer .prio-seg[data-p="3"]');
  await page.click('#dr-close');
  const d = await stored(page, 'D');
  check(d.priority === 3 && !('rank' in d) && !('rankDay' in d), 'drawer priority change clears rank and rankDay');
  // the next day, yesterday's manual order no longer counts: all three screens agree on the score order
  await page.evaluate(y => { const s = window.Pace.store.get(); s.tasks.forEach(t => { if (t.rankDay) t.rankDay = y; }); window.Pace.store.save(); window.renderToday(); }, yesterday);
  const fresh = await mosaicOrder(page);
  await page.click('#today-view-toggle');
  eq((await listBands(page)).replace(/\|/g, ''), fresh, 'list = mosaic after rollover');
  eq(await sortQueue(page), fresh, 'sort queue = mosaic after rollover');
  await page.evaluate(() => window.Pace.showScreen('today'));
  // (manual orders are now yesterday's, so the category order below decides again)

  console.log('== category order change re-renders when Today comes back');
  await page.click('#today-view-toggle'); // mosaic
  const before = await mosaicOrder(page);
  await page.evaluate(() => { const s = window.Pace.store.get(); s.categories = ['social','home','health','selfcare','creative','admin','work']; window.Pace.store.save(); window.Pace.showScreen('categories'); });
  eq(await mosaicOrder(page), before, 'no change while away');
  await page.evaluate(() => window.Pace.showScreen('today'));
  check(await mosaicOrder(page) !== before, 'order updated on return to Today (' + before + ' -> ' + await mosaicOrder(page) + ')');

  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();

  console.log('== first tile is not forced to hero; yesterday\'s check-in does not rank');
  const st2 = makeState({
    tasks: [
      makeTask('Laundry', { id: 'L', priority: 2, energy: 'body', capacity: 'high', category: 'home', createdAt: ts(1) }),
      makeTask('Emails',  { id: 'M', priority: 2, energy: 'mind', capacity: 'low',  category: 'work', createdAt: ts(2) }),
      makeTask('Nap',     { id: 'N', priority: 4, energy: 'body', capacity: 'low',  category: 'selfcare', createdAt: ts(3) })
    ],
    checkins: [{ ...LOW_CI, date: yesterday }]
  });
  const b = await openApp(browser, srv.url, { state: st2, context: { timezoneId: 'UTC' } });
  await b.page.evaluate(() => window.Pace.showScreen('today'));
  eq(await mosaicOrder(b.page), 'MLN', 'priority + category order only (yesterday ignored)');
  const sz2 = await b.page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile')].map(e => [...e.classList].find(c => c.startsWith('s-'))).join(' '));
  // no check-in today: the medium default tile count (3), not yesterday's low-day 2
  eq(sz2, 's-lg s-lg s-sm', 'first tile keeps its own size (p2 = s-lg); medium default count before checking in');
  check(!(await b.page.isVisible('#strip-rank-note')), 'no strip line without a check-in today');
  check(b.errors.length === 0, 'no page errors' + (b.errors.length ? ': ' + b.errors.join(' | ') : ''));
  await b.ctx.close();

  console.log('== quick-add infers weights and category');
  const c = await openApp(browser, srv.url, { state: makeState({ tasks: [] }), context: { timezoneId: 'UTC' } });
  await c.page.evaluate(() => window.Pace.showScreen('today'));
  await c.page.fill('#empty-quick-add', 'Call the pharmacy ASAP');
  await c.page.press('#empty-quick-add', 'Enter');
  const added = await c.page.evaluate(() => JSON.parse(localStorage.getItem('pace.state.v1')).tasks[0]);
  eq(added && added.priority, 1, 'urgent words -> priority 1');
  eq(added && added.category, 'health', 'category guessed, not always admin');
  eq(added && added.capacity, 'low', 'quick call -> low effort');
  eq(added && added.energy, 'mind', 'a call is mind work');
  check(c.errors.length === 0, 'no page errors' + (c.errors.length ? ': ' + c.errors.join(' | ') : ''));
  await c.ctx.close();
} catch(e){
  failures++; console.log('  FAIL threw: ' + (e && e.stack || e));
} finally {
  await browser.close();
  await srv.close();
}
console.log(failures ? `ranking e2e: ${failures} failure(s)` : 'ranking e2e: all passed');
process.exit(failures ? 1 : 0);
