// E2E: brain-dump parsing + breakdown through the real UI, with the Anthropic API mocked.
// Run: node tests/e2e/parsing.mjs
import { serve, launch, openApp, makeState, makeTask, mockAnthropic, localDate } from '../helpers.mjs';

const results = []; let failed = 0;
function check(name, cond, detail=''){
  results.push((cond?'  ok   ':'  FAIL ')+name+(cond||!detail?'':'  -> '+detail));
  if(!cond) failed++;
}

const checkin = (over={}) => ({date:localDate(), energy:6, pain:3, focus:6, mood:6, capacity:'med', focusCategory:'health', ...over});
const KEY = {'pace.apikey':'sk-test-key'};

function tasksJSON(tasks){ return JSON.stringify({tasks}); }
const T1 = {title:'Call the pharmacy about the refill', why:'Almost out', category:'health', priority:1, energy:'mind', capacity:'low', confidence:0.95, source_text:'call the pharmacy'};
const T2 = {title:'Deep-clean the kitchen', why:'', category:'home', priority:3, energy:'body', capacity:'high', confidence:0.9, source_text:'clean the kitchen'};

async function setup(browser, url, {state, ls=KEY}={}){
  const app = await openApp(browser, url, {state: state || makeState({checkins:[checkin()]}), ls});
  await app.page.evaluate(()=>{ window.__paceAIRetryMs = 30; });
  return app;
}
async function sortDump(page, text){
  await page.evaluate(()=>window.Pace.showScreen('dump'));
  await page.fill('#dump-textarea', text);
  await page.click('#dump-sort-btn');
  // settle: either the sheet opens or a toast appears, and the button is re-enabled
  await page.waitForFunction(()=>!document.getElementById('dump-sort-btn').disabled &&
    (document.getElementById('sort-sheet').classList.contains('open') || window.__toasts.length), null, {timeout:8000});
}
const sheetOpen = page => page.evaluate(()=>document.getElementById('sort-sheet').classList.contains('open'));
const sheetNames = page => page.$$eval('#ss-list-1 .ss-name', els=>els.map(e=>e.textContent));
const sheetSub = page => page.textContent('#ss-sub-1');
const stored = page => page.evaluate(()=>window.Pace.store.get().tasks);

const srv = await serve(); const browser = await launch();
try {
  /* 1. Clean JSON: request shape, focus outside the dump, weights reach the stored task */
  {
    const {page, ctx, errors, toasts} = await setup(browser, srv.url);
    const bodies = await mockAnthropic(page, ()=>({text: tasksJSON([T1, T2])}));
    await sortDump(page, 'call the pharmacy clean the kitchen');
    check('clean JSON: sheet shows the model tasks', JSON.stringify(await sheetNames(page)) === JSON.stringify([T1.title, T2.title]), JSON.stringify(await sheetNames(page)));
    check('clean JSON: marked as sorted with AI', /sorted with AI/.test(await sheetSub(page)));
    const b = bodies[0]; const prompt = b.messages[0].content;
    check('request asks for a JSON schema (structured outputs)', b.output_config && b.output_config.format && b.output_config.format.type === 'json_schema' && !!b.output_config.format.schema.properties.tasks.items.properties.capacity);
    const open = prompt.lastIndexOf('<dump>'), close = prompt.lastIndexOf('</dump>');
    const inside = prompt.slice(open, close);
    check('dump is delimited and is the last thing in the prompt', open > 0 && prompt.slice(close).trim() === '</dump>' && inside.includes('call the pharmacy clean the kitchen'));
    check('focus hint is in the instructions, not inside the dump', /TODAY'S FOCUS[^\n]*Health/.test(prompt.slice(0, open)) && !/focus|prioritize|Health/i.test(inside));
    await page.click('#ss-confirm-btn');
    await page.waitForFunction(()=>!document.getElementById('ss-step-3').classList.contains('hidden'));
    const ts = await stored(page);
    const k = ts.find(t=>t.name===T2.title), p = ts.find(t=>t.name===T1.title);
    check('capacity from the model is stored', k && k.capacity==='high' && p && p.capacity==='low', JSON.stringify(ts.map(t=>[t.name,t.capacity])));
    check('priority/energy/why from the model are stored', p && p.priority===1 && p.energy==='mind' && p.why==='Almost out' && k.priority===3 && k.energy==='body');
    check('no failure toast on success', !(await toasts()).length, JSON.stringify(await toasts()));
    check('no page errors (clean)', !errors.length, errors.join(' | '));
    await ctx.close();
  }

  /* 2-4. Prose before JSON, fenced JSON, thinking block first */
  const variants = [
    ['prose before JSON', {text: 'Sure! Here are your [2] tasks:\n' + JSON.stringify([T1, T2]) + '\nHope that helps.'}],
    ['fenced JSON', {text: '```json\n' + tasksJSON([T1, T2]) + '\n```'}],
    ['thinking block first', {blocks: [{type:'thinking', thinking:'Let me think [about] this {'}, {type:'text', text: tasksJSON([T1, T2])}]}],
  ];
  for(const [label, reply] of variants){
    const {page, ctx, toasts} = await setup(browser, srv.url);
    await mockAnthropic(page, ()=>reply);
    await sortDump(page, 'call the pharmacy clean the kitchen');
    const names = await sheetNames(page);
    check(label+': both tasks in the sheet', names.length===2 && names[0]===T1.title, JSON.stringify(names));
    check(label+': AI-sorted, no fallback toast', /sorted with AI/.test(await sheetSub(page)) && !(await toasts()).length, JSON.stringify(await toasts()));
    await ctx.close();
  }

  /* 5. Truncated at max_tokens: complete objects before the cut survive */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    const full = tasksJSON([T1, T2]);
    await mockAnthropic(page, ()=>({text: full.slice(0, full.indexOf('Deep-clean') + 4), stop_reason:'max_tokens'}));
    await sortDump(page, 'call the pharmacy clean the kitchen');
    check('truncated: the complete task is kept', JSON.stringify(await sheetNames(page)) === JSON.stringify([T1.title]), JSON.stringify(await sheetNames(page)));
    check('truncated: says it may have missed the end', (await toasts()).some(t=>/long one/.test(t)), JSON.stringify(await toasts()));
    await ctx.close();
  }

  /* 6. 529 then success: one quiet retry */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    let n = 0;
    const bodies = await mockAnthropic(page, ()=>(++n === 1 ? {status:529} : {text: tasksJSON([T1])}));
    await sortDump(page, 'call the pharmacy');
    check('529 then success: retried once', bodies.length === 2, String(bodies.length));
    check('529 then success: AI result shown, no toast', /sorted with AI/.test(await sheetSub(page)) && !(await toasts()).length, JSON.stringify(await toasts()));
    await ctx.close();
  }

  /* 6b. 529 twice: honest "busy" toast, simple sort */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    const bodies = await mockAnthropic(page, ()=>({status:529}));
    await sortDump(page, 'call the pharmacy pick up the dry cleaning');
    check('529 twice: busy toast', (await toasts()).some(t=>/busy/.test(t)) && bodies.length===2, JSON.stringify(await toasts()));
    check('529 twice: simple sort with 2 tasks', /simple sort/.test(await sheetSub(page)) && (await sheetNames(page)).length===2);
    await ctx.close();
  }

  /* 7. 401: key toast, no retry */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    const bodies = await mockAnthropic(page, ()=>({status:401}));
    await sortDump(page, 'call the pharmacy pick up the dry cleaning');
    check('401: key toast', (await toasts()).some(t=>/key doesn.t seem right/.test(t)), JSON.stringify(await toasts()));
    check('401: not retried', bodies.length === 1);
    check('401: simple sort still opens', await sheetOpen(page) && /simple sort/.test(await sheetSub(page)));
    await ctx.close();
  }

  /* 8. Network failure */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    await page.route('https://api.anthropic.com/**', r=>r.abort('internetdisconnected'));
    await sortDump(page, 'call the pharmacy pick up the dry cleaning');
    check('network failure: reach toast', (await toasts()).some(t=>/Couldn.t reach the AI/.test(t)), JSON.stringify(await toasts()));
    check('network failure: simple sort opens', await sheetOpen(page) && (await sheetNames(page)).length===2);
    await ctx.close();
  }

  /* 8b. Garbage reply: honest "garbled" toast, not "couldn't reach" */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    await mockAnthropic(page, ()=>({text:'I am not sure what you mean.'}));
    await sortDump(page, 'call the pharmacy');
    check('unusable reply: garbled toast', (await toasts()).some(t=>/garbled/.test(t)), JSON.stringify(await toasts()));
    await ctx.close();
  }

  /* 9. "You decide" blocks both confirm buttons until chosen */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    await mockAnthropic(page, ()=>({text: tasksJSON([T1, {...T2, title:'Sort the invoices', category:'admin', confidence:0.3}])}));
    await sortDump(page, 'x');
    await page.click('#ss-confirm-btn');
    await page.waitForTimeout(150);
    check('you decide: confirm saves nothing', (await stored(page)).length === 0);
    check('you decide: gentle prompt shown', (await toasts()).some(t=>/needs a home/.test(t)), JSON.stringify(await toasts()));
    check('you decide: picker opened', await page.evaluate(()=>!document.querySelector('#ss-list-1 .ss-catpick').classList.contains('hidden')));
    // edit step's save button is blocked too
    await page.click('#ss-edit-btn');
    await page.click('#ss-save-btn');
    await page.waitForTimeout(150);
    check('you decide: save button also blocked', (await stored(page)).length === 0 && await page.isVisible('#ss-step-1'));
    // choose Work, then confirm
    await page.evaluate(()=>{ const pick=document.querySelector('#ss-list-1 .ss-catpick'); pick.classList.remove('hidden'); });
    await page.click('#ss-list-1 .ss-catpick-btn:has-text("Work")');
    await page.click('#ss-confirm-btn');
    await page.waitForFunction(()=>!document.getElementById('ss-step-3').classList.contains('hidden'));
    const ts = await stored(page);
    check('you decide: saved with the chosen category', ts.length===2 && ts.find(t=>t.name==='Sort the invoices').category==='work', JSON.stringify(ts.map(t=>[t.name,t.category])));
    await ctx.close();
  }

  /* 10. Empty parse keeps the text (AI says nothing to do; and no-AI local parse) */
  {
    const {page, ctx, toasts} = await setup(browser, srv.url);
    await mockAnthropic(page, ()=>({text: '{"tasks":[]}'}));
    await sortDump(page, "honestly I'm just so tired this week");
    check('AI empty: no sheet', !(await sheetOpen(page)));
    check('AI empty: text kept', (await page.inputValue('#dump-textarea')) === "honestly I'm just so tired this week");
    check('AI empty: says so', (await toasts()).some(t=>/didn.t find anything to do/.test(t)), JSON.stringify(await toasts()));
    await ctx.close();
  }
  {
    const {page, ctx, toasts} = await setup(browser, srv.url, {ls:{}});
    await sortDump(page, "I'm so tired");
    check('local empty: no sheet, text kept, toast', !(await sheetOpen(page)) && (await page.inputValue('#dump-textarea')) === "I'm so tired" && (await toasts()).some(t=>/couldn.t find a task/.test(t)), JSON.stringify(await toasts()));
    await ctx.close();
  }

  /* 11. Local parser through the UI: unpunctuated speech, compounds, abbreviations */
  {
    const {page, ctx, errors} = await setup(browser, srv.url, {ls:{}});
    await sortDump(page, 'um so I need to call the pharmacy pick up the dry cleaning email sam about the invoice');
    check('local speech: 3 verb-first tasks', JSON.stringify(await sheetNames(page)) === JSON.stringify(['Call the pharmacy','Pick up the dry cleaning','Email sam about the invoice']), JSON.stringify(await sheetNames(page)));
    await page.click('#ss-cancel-btn');
    await sortDump(page, 'buy mac and cheese\nDr. Smith appointment at 3.30 p.m.');
    check('local: compounds and abbreviations stay whole', JSON.stringify(await sheetNames(page)) === JSON.stringify(['Buy mac and cheese','Dr. Smith appointment at 3.30 p.m.']), JSON.stringify(await sheetNames(page)));
    await page.click('#ss-confirm-btn');
    await page.waitForFunction(()=>!document.getElementById('ss-step-3').classList.contains('hidden'));
    const ts = await stored(page);
    check('local: stored tasks carry capacity/energy/priority', ts.length===2 && ts.every(t=>['low','med','high'].includes(t.capacity) && ['body','mind','both'].includes(t.energy) && t.priority>=1 && t.priority<=5));
    check('no page errors (local)', !errors.length, errors.join(' | '));
    await ctx.close();
  }

  /* 12. Breakdown: low-capacity day defaults to 5 steps; steps carry capacity; manual choice wins */
  {
    const task = makeTask('Sort out car insurance', {id:'car1', category:'admin', priority:2});
    const state = makeState({tasks:[task], checkins:[checkin({energy:2, pain:8, focus:2, capacity:'low'})]});
    const {page, ctx, errors} = await setup(browser, srv.url, {state});
    const steps5 = Array.from({length:5}, (_, i)=>({title:'Step '+(i+1), energy:'mind', capacity: i===4 ? 'med' : 'low'}));
    const bodies = await mockAnthropic(page, b=>{
      const p = b.messages[0].content;
      const n = /exactly 5 steps/.test(p) ? 5 : 3;
      return {blocks:[{type:'thinking', thinking:''}, {type:'text', text: 'Here you go:\n' + JSON.stringify({steps: steps5.slice(0, n)})}]};
    });
    await page.evaluate(()=>window.openDrawer('car1'));
    await page.click('#dr-breakdown-btn');
    await page.waitForFunction(()=>document.querySelectorAll('#bd-inputs .bd-input').length && document.querySelector('#bd-inputs .bd-input').value);
    const p0 = bodies[0].messages[0].content;
    check('breakdown: low day asks for 5 steps', /exactly 5 steps/.test(p0) && /low-energy day/.test(p0));
    check('breakdown: 5-step pill is on', await page.evaluate(()=>document.querySelector('.bd-gran-btn[data-steps="5"]').classList.contains('on')));
    check('breakdown: schema requested', bodies[0].output_config && bodies[0].output_config.format.type==='json_schema');
    check('breakdown: task delimited', /<task>Sort out car insurance<\/task>/.test(p0));
    // user picks 3 → regenerated with 3
    await page.click('.bd-gran-btn[data-steps="3"]');
    await page.waitForFunction(()=>document.querySelectorAll('#bd-inputs .bd-input').length===3 && document.querySelector('#bd-inputs .bd-input').value);
    check('breakdown: manual choice wins (3 steps requested)', /exactly 3 steps/.test(bodies[bodies.length-1].messages[0].content));
    await page.click('.bd-gran-btn[data-steps="5"]');
    await page.waitForFunction(()=>document.querySelectorAll('#bd-inputs .bd-input').length===5 && document.querySelectorAll('#bd-inputs .bd-input')[4].value);
    await page.click('#bd-confirm');
    await page.waitForTimeout(200);
    const ts = await stored(page);
    check('breakdown: 5 children replace the parent', ts.length===5 && !ts.find(t=>t.id==='car1'), JSON.stringify(ts.map(t=>t.name)));
    check('breakdown: each step keeps its own capacity', ts.filter(t=>t.capacity==='low').length===4 && ts.find(t=>t.name==='Step 5').capacity==='med', JSON.stringify(ts.map(t=>[t.name,t.capacity])));
    check('no page errors (breakdown)', !errors.length, errors.join(' | '));
    await ctx.close();
  }
  {
    // Medium day → 3 by default; outage → honest status line, fields usable
    const task = makeTask('Sort out car insurance', {id:'car2'});
    const {page, ctx} = await setup(browser, srv.url, {state: makeState({tasks:[task], checkins:[checkin()]})});
    const bodies = await mockAnthropic(page, ()=>({status:401}));
    await page.evaluate(()=>window.openDrawer('car2'));
    await page.click('#dr-breakdown-btn');
    await page.waitForFunction(()=>/key/.test((document.getElementById('bd-ai-status')||{}).textContent||''));
    check('breakdown: medium day asks for 3', /exactly 3 steps/.test(bodies[0].messages[0].content));
    check('breakdown: 401 shows an honest note and 3 empty fields', (await page.$$('#bd-inputs .bd-input')).length === 3);
    await ctx.close();
  }
} catch(e){
  failed++; results.push('  FAIL threw: '+(e && e.stack || e));
} finally {
  await browser.close(); await srv.close();
}
console.log(results.join('\n'));
console.log(failed ? `parsing e2e: ${failed} failed` : 'parsing e2e: all passed');
process.exit(failed ? 1 : 0);
