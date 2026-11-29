// A stalled AI call never traps the person: "tap to skip" and a hard timeout both
// end in the simple sort, and a normal reply still sorts with AI.
import { serve, launch, openApp, makeState, makeTask } from '../helpers.mjs';

let fails = 0;
const check = (ok, label) => { console.log((ok ? '  ok   ' : '  FAIL ') + label); if(!ok) fails++; };

async function setup(browser, url, mode){
  const app = await openApp(browser, url, { state: makeState({ checkins: [] }), ls: { 'pace.apikey': 'sk-test' } });
  const { page } = app;
  await page.evaluate(() => { window.__paceAITimeoutMs = 1500; });
  await page.route('https://api.anthropic.com/**', route => {
    if(mode === 'hang') return; // never answer
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ tasks: [{ title: 'Call the pharmacy', name: 'call the pharmacy', category: 'health', priority: 2, energy: 'mind', capacity: 'low', why: null, source_text: 'call the pharmacy', confidence: 0.9 }] }) }], stop_reason: 'end_turn' }) });
  });
  await page.evaluate(() => window.Pace.showScreen('dump'));
  await page.fill('#dump-textarea', 'call the pharmacy, buy stamps');
  return app;
}
const sheetOpen = page => page.evaluate(() => document.getElementById('sort-sheet').classList.contains('open'));
const btnText = page => page.evaluate(() => document.getElementById('dump-sort-btn').textContent.trim());

const srv = await serve(); const browser = await launch();
try {
  console.log('== AI reply arrives: sorts with AI');
  { const a = await setup(browser, srv.url, 'ok');
    await a.page.click('#dump-sort-btn'); await a.page.waitForFunction(() => document.getElementById('sort-sheet').classList.contains('open'));
    check((await a.page.textContent('#ss-list-1')).includes('Call the pharmacy'), 'AI titles shown');
    check(/Sort into canvas/.test(await btnText(a.page)), 'button restored');
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await a.ctx.close(); }

  console.log('== AI hangs, person taps to skip');
  { const a = await setup(browser, srv.url, 'hang');
    await a.page.click('#dump-sort-btn'); await a.page.waitForTimeout(200);
    check(/tap to skip/.test(await btnText(a.page)), 'button offers "tap to skip" while sorting');
    check(!(await a.page.isDisabled('#dump-sort-btn')), 'button stays tappable');
    await a.page.click('#dump-sort-btn'); await a.page.waitForTimeout(300);
    check(await sheetOpen(a.page), 'simple sort sheet opens at once');
    check((await a.toasts()).length === 0, 'no error toast for a chosen skip: ' + JSON.stringify(await a.toasts()));
    check(/Sort into canvas/.test(await btnText(a.page)), 'button restored');
    await a.ctx.close(); }

  console.log('== AI hangs, nobody taps: timeout falls back');
  { const a = await setup(browser, srv.url, 'hang');
    await a.page.click('#dump-sort-btn');
    await a.page.waitForFunction(() => document.getElementById('sort-sheet').classList.contains('open'), null, { timeout: 6000 });
    check(true, 'simple sort sheet opens after the timeout');
    check((await a.toasts()).some(t => /took too long/.test(t)), 'gentle "took too long" toast: ' + JSON.stringify(await a.toasts()));
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await a.ctx.close(); }
} finally { await browser.close(); await srv.close(); }
console.log(fails ? `timeout e2e: ${fails} failure(s)` : 'timeout e2e: all passed');
process.exit(fails ? 1 : 0);
