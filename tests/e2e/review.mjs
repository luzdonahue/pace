// Final-round review fixes, in the browser: voice attempts and leaving the dump screen,
// a slow IndexedDB open, the Today strip before today's check-in, and small copy fixes.
import { serve, launch, openApp, makeState, makeTask, localDate } from '../helpers.mjs';

let failures = 0;
function check(cond, msg){ if(cond) console.log('  ok   ' + msg); else { failures++; console.log('  FAIL ' + msg); } }
function eq(a, b, msg){ check(a === b, msg + (a === b ? '' : `  (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`)); }

const srv = await serve();
const browser = await launch();
const tapMic = page => page.evaluate(() => document.getElementById('dump-mic').click());
const box = page => page.evaluate(() => document.getElementById('dump-textarea').value);
const label = page => page.evaluate(() => document.getElementById('dump-mic-label').textContent);
const micBusy = page => page.evaluate(() => document.getElementById('dump-mic').classList.contains('listening') || document.getElementById('dump-mic').classList.contains('recording'));

/* getUserMedia that waits until the test answers, like an open permission prompt.
   Every stream handed out and every recorder started is recorded. */
const SLOW_PROMPT = () => {
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  window.__gum = []; window.__streams = []; window.__recorders = [];
  navigator.mediaDevices.getUserMedia = c => new Promise((res, rej) => window.__gum.push({ c, res, rej }));
  window.__answer = async i => { const s = await real({ audio: true }); window.__streams[i] = s; window.__gum[i].res(s); };
  const MR = window.MediaRecorder;
  window.MediaRecorder = function(stream, o){ const m = new MR(stream, o); window.__recorders.push({ m, stream }); return m; };
  window.MediaRecorder.isTypeSupported = MR.isTypeSupported;
  window.__live = i => window.__streams[i].getTracks().some(t => t.readyState === 'live');
};

try {
  console.log('== B: HQ voice — a tap while the permission prompt is open cancels that attempt');
  {
    const a = await openApp(browser, srv.url, { state: makeState(), ls: { 'pace.whisper': '1' } });
    const { page } = a;
    await page.evaluate(SLOW_PROMPT);
    await page.evaluate(() => window.Pace.showScreen('dump'));
    await tapMic(page);                       // attempt 0: prompt open
    check(await micBusy(page), 'mic shows it is waiting');
    await tapMic(page);                       // second tap: back out
    check(!(await micBusy(page)), 'UI resets on the second tap');
    await page.evaluate(() => window.__answer(0));   // the prompt answers late
    await page.waitForTimeout(300);
    eq(await page.evaluate(() => window.__recorders.length), 0, 'the cancelled attempt starts no recorder');
    check(!(await page.evaluate(() => window.__live(0))), "the cancelled attempt's microphone is released");
    check(!(await micBusy(page)), 'no recording indicator, and none needed');
    eq(await page.evaluate(() => window._whisperRecording), false, 'not recording');

    // tap (1) → cancel → tap (2); then (2) answers, then the stale (1) answers
    await tapMic(page); await tapMic(page); await tapMic(page);
    await page.evaluate(() => window.__answer(2));
    await page.waitForFunction(() => window.__recorders.length === 1);
    await page.evaluate(() => window.__answer(1));
    await page.waitForTimeout(300);
    eq(await page.evaluate(() => window.__recorders.length), 1, 'only the live attempt records');
    check(await page.evaluate(() => window._whisperMR === window.__recorders[0].m), 'recorder reference is not overwritten');
    check(!(await page.evaluate(() => window.__live(1))), 'stale stream stopped');
    check(await page.evaluate(() => window.__live(2)) && await micBusy(page), 'the live recording is shown as recording');
    await a.ctx.close();
  }

  console.log('== C: leaving the dump screen stops voice');
  {
    // Basic voice: a scriptable recognition that restarts whenever the browser ends a run.
    const a = await openApp(browser, srv.url, { state: makeState() });
    const { page } = a;
    await page.evaluate(() => {
      window.__recs = [];
      class FakeRec {
        constructor(){ window.__recs.push(this); }
        start(){ this.started = true; setTimeout(() => this.onaudiostart && this.onaudiostart(), 0); }
        stop(){ this.stopped = true; setTimeout(() => this.onend && this.onend(), 10); }
        abort(){ this.aborted = true; setTimeout(() => { this.onerror && this.onerror({ error: 'aborted' }); this.onend && this.onend(); }, 10); }
      }
      window.SpeechRecognition = window.webkitSpeechRecognition = FakeRec;
      window.__say = (t, fin) => { const r = window.__recs.at(-1); const x = [{ transcript: t }]; x.isFinal = fin; r.onresult && r.onresult({ resultIndex: 0, results: [x] }); };
      window.Pace.showScreen('dump');
    });
    await tapMic(page);
    await page.waitForTimeout(50);
    await page.evaluate(() => window.__say('call the bank', true));
    await page.evaluate(() => window.__say('and the', false));
    await page.evaluate(() => window.Pace.showScreen('today'));
    await page.waitForTimeout(200);
    eq(await page.evaluate(() => window._isMicListening()), false, 'basic voice stops when the app leaves the dump screen');
    const n = await page.evaluate(() => window.__recs.length);
    await page.evaluate(() => { const r = window.__recs.at(-1); r.onend && r.onend(); }); // the browser ends the run
    await page.waitForTimeout(200);
    eq(await page.evaluate(() => window.__recs.length), n, 'and does not restart itself');
    eq(await box(page), 'call the bank and the', 'what it heard stays in the box');

    // page hidden
    await page.evaluate(() => window.Pace.showScreen('dump'));
    await tapMic(page);
    await page.waitForTimeout(50);
    check(await page.evaluate(() => window._isMicListening()), 'listening again');
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(200);
    eq(await page.evaluate(() => window._isMicListening()), false, 'basic voice stops when the page is hidden');
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); });
    await a.ctx.close();
  }
  {
    // HQ voice: leaving mid-recording stops the recorder, releases the mic and keeps the audio.
    const a = await openApp(browser, srv.url, { state: makeState(), ls: { 'pace.whisper': '1' } });
    const { page } = a;
    await page.evaluate(SLOW_PROMPT);
    await page.evaluate(() => window.Pace.showScreen('dump'));
    await tapMic(page);
    await page.evaluate(() => window.__answer(0));
    await page.waitForFunction(() => window.__recorders.length === 1);
    await page.waitForTimeout(1300);           // some audio
    await page.evaluate(() => window.Pace.showScreen('today'));
    await page.waitForTimeout(400);
    eq(await page.evaluate(() => window.__recorders[0].m.state), 'inactive', 'HQ recorder stopped on leaving');
    check(!(await page.evaluate(() => window.__live(0))), 'microphone released');
    eq(await page.evaluate(() => window._whisperRecording || window._whisperTranscribing), false, 'not recording or transcribing in the background');
    await page.evaluate(() => window.Pace.showScreen('dump'));
    check(/recording kept/.test(await label(page)), 'the recording is kept for when they come back: ' + await label(page));
    check(/stepped away/.test(await page.evaluate(() => (document.getElementById('dump-voice-note') || {}).textContent || '')), 'a note says why it stopped');
    // a permission prompt still open when leaving: a late answer starts nothing
    await page.evaluate(() => document.getElementById('dump-voice-discard').click());
    await tapMic(page);
    await page.evaluate(() => window.Pace.showScreen('today'));
    await page.evaluate(() => window.__answer(1));
    await page.waitForTimeout(300);
    eq(await page.evaluate(() => window.__recorders.length), 1, 'no recorder starts after leaving during the prompt');
    check(!(await page.evaluate(() => window.__live(1))), 'and its microphone is released');
    await a.ctx.close();
  }

  console.log('== D: a slow IndexedDB open never overwrites the durable copy with a default');
  {
    const real = makeState({ tasks: [makeTask('Keep me', { id: 'keep' })], checkins: [] });
    const a = await openApp(browser, srv.url, { state: real });
    const { page, ctx } = a;
    const idbState = () => page.evaluate(() => new Promise(res => {
      const r = indexedDB.open('pace', 1);
      r.onsuccess = () => { const g = r.result.transaction('kv').objectStore('kv').get('state'); g.onsuccess = () => { r.result.close(); res(g.result ? JSON.parse(g.result) : null); }; };
    }));
    await page.waitForFunction(() => window.Pace.storageAdapter ? window.Pace.storageAdapter._settled : true);
    await page.waitForTimeout(300);
    eq((await idbState())?.tasks?.[0]?.id, 'keep', 'durable copy holds the real data');
    // From now on IndexedDB opens slowly (4 s, past the 2.5 s safety boot), and localStorage is evicted.
    await ctx.addInitScript(() => {
      const realOpen = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function(...args){
        const req = realOpen.apply(this, args);
        if(!localStorage.getItem('__slowIdb') || !document.querySelector) return req;
        let fn = null;
        Object.defineProperty(req, 'onsuccess', { configurable: true, set(f){ fn = f; }, get(){ return fn; } });
        req.addEventListener('success', e => setTimeout(() => fn && fn.call(req, e), 4000));
        return req;
      };
    });
    await page.evaluate(() => { localStorage.setItem('__slowIdb', '1'); localStorage.removeItem('pace.state.v1'); });
    await page.reload();
    await page.waitForTimeout(3000);       // the safety boot has run on a default state
    eq(await page.evaluate(() => localStorage.getItem('pace.state.v1')), null, 'nothing is saved before init settles');
    await page.waitForTimeout(2500);       // IndexedDB has answered now
    eq(await page.evaluate(() => window.Pace.store.get().tasks.map(t => t.id).join()), 'keep', 'the app reloads the durable copy');
    await page.evaluate(() => { window.Pace.store.get().tasks[0].name = 'Kept and edited'; window.Pace.store.save(); });
    await page.waitForTimeout(300);
    eq((await idbState())?.tasks?.[0]?.name, 'Kept and edited', 'later writes carry the real data, not a default');
    eq(JSON.parse(await page.evaluate(() => localStorage.getItem('pace.state.v1'))).tasks[0].id, 'keep', 'localStorage restored too');
    // A not-onboarded default sitting in localStorage loses to real data in IndexedDB.
    await page.evaluate(() => { localStorage.removeItem('__slowIdb'); localStorage.setItem('pace.state.v1', JSON.stringify({ tasks: [], checkins: [], onboarded: false, dayConvention: 'local' })); });
    await page.reload();
    await page.waitForFunction(() => window.Pace && document.querySelector('[data-screen].active'));
    await page.waitForTimeout(500);
    eq(await page.evaluate(() => window.Pace.store.get().tasks.map(t => t.id).join()), 'keep', 'both copies present: the one with real data wins');
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await ctx.close();
  }

  console.log("== E: one definition of today's check-in");
  {
    const today = localDate(), yesterday = localDate(new Date(Date.now() - 86400000));
    const tasks = Array.from({ length: 7 }, (_, i) => makeTask('Task ' + i, { id: 't' + i, createdAt: '2026-11-01T0' + i + ':00:00.000Z' }));
    const state = makeState({ tasks, prefs: { reminders: false, flare: false, medTasks: 4 }, lastCheckinDate: yesterday,
      checkins: [{ date: yesterday, energy: 9, focus: 9, pain: 1, mood: 7, capacity: 'high', focusCategory: 'admin' }] });
    const a = await openApp(browser, srv.url, { state });
    const { page } = a;
    eq(await page.evaluate(() => document.querySelector('[data-screen].active').dataset.screen), 'checkin', 'a new day asks for a check-in');
    await page.evaluate(() => window.Pace.showScreen('today'));   // they go to Today first
    const strip = () => page.evaluate(() => ['strip-energy', 'strip-pain', 'strip-focus'].map(id => document.getElementById(id).textContent).join(' '));
    eq(await strip(), '– – –', "yesterday's numbers are not shown as today's");
    const note = await page.textContent('#strip-cap-note');
    check(/No check-in yet today/.test(note) && !/capacity|focus:/.test(note), 'one gentle invitation instead of a capacity note: ' + note.trim());
    eq(await page.evaluate(() => document.querySelectorAll('#today-tiles .tile').length), 4, 'tile count is the medium default from settings (4), not yesterday\'s high (5)');
    await page.click('#strip-checkin-invite');
    eq(await page.evaluate(() => document.querySelector('[data-screen].active').dataset.screen), 'checkin', 'the invitation opens the check-in');
    // after checking in today, the strip shows today's numbers
    await page.evaluate(today => { window.Pace.store.saveCheckin({ date: today, energy: 2, focus: 3, pain: 7, mood: 5, capacity: 'low', focusCategory: null }); window.Pace.showScreen('today'); }, today);
    eq(await strip(), '2 7 3', "today's check-in fills the strip");
    eq(await page.evaluate(() => document.querySelectorAll('#today-tiles .tile').length), 2, 'and sets the tile count');
    check(/Low capacity/.test(await page.textContent('#strip-cap-note')), 'capacity note from today');
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await a.ctx.close();
  }

  console.log('== G: breakdown steps stay in their order on every screen');
  {
    const today = localDate();
    const state = makeState({ tasks: [makeTask('Sort the spare room', { id: 'room', priority: 3, energy: 'both', category: 'home' }),
                                       makeTask('Reply to Jo', { id: 'jo', priority: 3, energy: 'mind', capacity: 'low', category: 'social' })],
      checkins: [{ date: today, energy: 6, focus: 7, pain: 8, mood: 5, capacity: 'med', focusCategory: null }] });
    const a = await openApp(browser, srv.url, { state });
    const { page } = a;
    await page.evaluate(() => { window.Pace.showScreen('today'); window.Pace.openDrawer('room'); });
    await page.click('#dr-breakdown-btn');
    const steps = ['Carry the boxes to the hall', 'Sweep the floor', 'Write a list of what to donate'];
    const inputs = await page.$$('#bd-inputs .bd-input');
    for(let i = 0; i < 3; i++) await inputs[i].fill(steps[i]);
    await page.click('#bd-confirm');
    const st = await page.evaluate(() => window.Pace.store.get().tasks);
    const kids = st.filter(t => steps.includes(t.name));
    check(kids.length === 3 && new Set(kids.map(t => t.groupId)).size === 1 && !!kids[0].groupId, 'steps share one group id');
    eq(kids.map(t => t.groupSeq).join(), '0,1,2', 'and carry their sequence');
    const ids = await page.evaluate(() => [...document.querySelectorAll('#today-tiles .tile, #today-backlog-tiles .bk2-tile')].map(e => e.dataset.taskId));
    const names = ids.map(id => st.find(t => t.id === id).name).filter(n => steps.includes(n));
    eq(names.join(' | '), steps.join(' | '), 'mosaic shows step 1 before step 3 even on a high-pain day (step 3 is the easier one)');
    await page.click('#today-view-toggle');
    const listNames = await page.evaluate(() => [...document.querySelectorAll('#today-list-view .tl-row .tl-name')].map(e => e.textContent));
    eq(listNames.filter(n => steps.includes(n)).join(' | '), steps.join(' | '), 'list view too');
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await a.ctx.close();
  }

  console.log('== L: copy — a paused match, and the goal toast');
  {
    const tomorrow = localDate(new Date(Date.now() + 86400000));
    const state = makeState({ tasks: [makeTask('Call the bank about the card', { id: 'bank', notTodayUntil: tomorrow, puntCount: 1 })],
      goals: [{ id: 'g1', name: 'Calm home', why: 'rest', pct: 0, color: '#639922', expanded: true, tasks: [], nextTask: { name: 'Clear the hall table', category: 'home', priority: 3 } }] });
    const a = await openApp(browser, srv.url, { state });
    const { page } = a;
    await page.evaluate(() => { window.Pace.showScreen('today'); window._addTaskWithMerge({ id: 'n1', name: 'call the bank about the card', category: 'admin', priority: 3, energy: 'mind', capacity: 'low', types: [], why: '', notes: [], emotion: null, status: 'today', createdAt: new Date().toISOString(), completedAt: null }); });
    await page.waitForSelector('#merge-modal', { state: 'visible' });
    const msg = await page.textContent('#merge-msg');
    check(/set aside for today/.test(msg) && !/already here/.test(msg), 'paused match: "set aside for today", not "already here": ' + msg);
    await page.click('#merge-btn-cancel');
    await page.evaluate(() => window.Pace.showScreen('goals'));
    await page.evaluate(() => window._renderGoals());
    await page.click('.goal-break-btn >> nth=0');
    await page.waitForTimeout(150);
    const t = (await a.toasts()).join(' / ');
    check(/Added to today/.test(t) && !/\bp\d\b/.test(t), 'goal toast has no internal jargon: ' + t);
    check((await page.evaluate(() => window.Pace.store.get().tasks)).some(x => x.name === 'Clear the hall table'), 'goal step added');
    check(a.errors.length === 0, 'no page errors' + (a.errors.length ? ': ' + a.errors.join(' | ') : ''));
    await a.ctx.close();
  }
} finally {
  await browser.close();
  await srv.close();
}
console.log(failures ? `review e2e: ${failures} failure(s)` : 'review e2e: all passed');
process.exit(failures ? 1 : 0);
