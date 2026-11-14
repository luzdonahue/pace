// Voice capture: HQ voice (Whisper worker) and basic voice (browser speech recognition).
// Real speech recognition and the real model download cannot run here, so:
//  - the Whisper library URL is routed to a small fake ES module (same URL the worker imports),
//    which also performs the network steps the real library does (first model request,
//    runtime loader import, .wasm fetch + WebAssembly compile) so CSP problems show up;
//  - SpeechRecognition is replaced by a scriptable fake through an init script.
import fs from 'node:fs'; import path from 'node:path';
import { serve, launch, openApp, makeState, ROOT } from '../helpers.mjs';

const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/transformers.min.js';
const ORT_MJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/ort-wasm-simd-threaded.jsep.mjs';
const ORT_WASM = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/ort-wasm-simd-threaded.jsep.wasm';
const HF_CONFIG = 'https://huggingface.co/onnx-community/whisper-base.en/resolve/main/config.json';
const META_CSP = fs.readFileSync(path.join(ROOT,'index.html'),'utf8').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
const OLD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https://api.anthropic.com https://*.workers.dev; img-src 'self'; worker-src 'self'";

// The fake library. mode: ok | fail | hang | badaudio
const fakeLib = (mode, text) => `
export const env = {};
export async function pipeline(task, model, opts){
  // the same network steps the real library takes before it can transcribe
  const r = await fetch(${JSON.stringify(HF_CONFIG)}); await r.text();
  await import(${JSON.stringify(ORT_MJS)});
  const bytes = await (await fetch(${JSON.stringify(ORT_WASM)})).arrayBuffer();
  await WebAssembly.compile(bytes);
  if(opts && opts.progress_callback){ opts.progress_callback({status:'progress', loaded:50, total:100}); }
  ${mode==='fail' ? "throw new Error('model files unavailable');" : ''}
  ${mode==='hang' ? "await new Promise(()=>{});" : ''}
  return async (audio, o) => {
    ${mode==='badaudio' ? "throw new Error('bad audio');" : ''}
    if(!(audio instanceof Float32Array) || !audio.length) throw new Error('no audio given');
    if(!o || o.chunk_length_s !== 30) throw new Error('long audio must be chunked');
    return { text: ${JSON.stringify(text)} };
  };
}`;

let failures = 0;
function check(cond, msg){ if(cond) console.log('  ok  ' + msg); else { failures++; console.log('  FAIL ' + msg); } }

const srv = await serve();
const browser = await launch();

/* Open the app with Whisper on, the library routed to the fake, and network capture. */
async function openWhisper({ mode='ok', text=' buy oat milk and call the pharmacy ', workerCsp=null, workerStatus=200, seedText='' } = {}){
  const app = await openApp(browser, srv.url, { state: makeState(), ls: {'pace.whisper':'1'} });
  const { page, ctx } = app;
  const net = { lib:0, hf:0, ortMjs:0, wasm:0, workers:[] , mode, text };
  page.on('worker', w => net.workers.push(w.url()));
  const consoleMsgs = []; page.on('console', m => consoleMsgs.push(m.type()+': '+m.text()));
  const H = {'access-control-allow-origin':'*'};
  if(workerCsp || workerStatus !== 200) await ctx.route('**/whisper-worker.js', async r => {
    if(workerStatus !== 200) return r.fulfill({status: workerStatus, body:''});
    const resp = await r.fetch(); r.fulfill({ response: resp, headers: {...resp.headers(), 'content-security-policy': workerCsp} });
  });
  await ctx.route(LIB, r => { net.lib++; r.fulfill({status:200, headers:H, contentType:'text/javascript', body: fakeLib(net.mode, net.text)}); });
  await ctx.route(ORT_MJS, r => { net.ortMjs++; r.fulfill({status:200, headers:H, contentType:'text/javascript', body:'export default 1;'}); });
  await ctx.route(ORT_WASM, r => { net.wasm++; r.fulfill({status:200, headers:H, contentType:'application/wasm', body: Buffer.from([0,0x61,0x73,0x6d,1,0,0,0])}); });
  await ctx.route('https://huggingface.co/**', r => { net.hf++; r.fulfill({status:200, headers:H, contentType:'application/json', body:'{}'}); });
  await page.evaluate((seedText) => {
    window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective+' '+e.blockedURI));
    window.__recsMade = 0;
    // Any speech recognition started behind the user's back would show up here.
    const R = window.SpeechRecognition || window.webkitSpeechRecognition;
    if(R){ const W = function(){ window.__recsMade++; return new R(); }; window.SpeechRecognition = window.webkitSpeechRecognition = W; }
    window.Pace.showScreen('dump');
    document.getElementById('dump-textarea').value = seedText;
  }, seedText);
  return { ...app, net, consoleMsgs };
}
const tapMic = page => page.evaluate(() => document.getElementById('dump-mic').click());
const box = page => page.evaluate(() => document.getElementById('dump-textarea').value);
const note = page => page.evaluate(() => (document.getElementById('dump-voice-note')||{}).textContent || '');
const label = page => page.evaluate(() => document.getElementById('dump-mic-label').textContent);
async function record(page, ms=1200){ await tapMic(page); await page.waitForTimeout(ms); await tapMic(page); }
const cspProblems = (a) => a.consoleMsgs.filter(m => /Content Security Policy|content security policy/i.test(m));

try {
  /* ---------------- HQ voice ---------------- */
  console.log('Whisper toggle');
  {
    const a = await openApp(browser, srv.url, { state: makeState() });
    await a.page.evaluate(() => document.getElementById('whisper-toggle').click());
    check(await a.page.evaluate(() => localStorage.getItem('pace.whisper')) === '1', 'tapping the Settings toggle turns HQ voice on (no inline handler blocked by CSP)');
    check(!a.errors.some(e => /Content Security Policy/.test(e)), 'no CSP error from the toggle');
    await a.ctx.close();
  }

  console.log('Whisper: record → stop → worker starts, no CSP violation, text lands after existing text');
  {
    const a = await openWhisper({ seedText: 'call mum' });
    await record(a.page);
    await a.page.waitForFunction(() => document.getElementById('dump-textarea').value !== 'call mum', null, {timeout:15000}).catch(()=>{});
    check(a.net.workers.some(u => u.endsWith('/whisper-worker.js')), 'same-origin module worker started: ' + a.net.workers.join(','));
    check(a.net.lib === 1 && a.net.hf >= 1, 'library import and first model request left the page');
    check((await a.page.evaluate(() => window.__csp)).length === 0, 'no securitypolicyviolation events on the page');
    check(cspProblems(a).length === 0, 'no CSP messages on the console: ' + cspProblems(a).join(' | '));
    check(await box(a.page) === 'call mum buy oat milk and call the pharmacy', 'stubbed result appended after existing text: ' + JSON.stringify(await box(a.page)));
    check(await a.page.evaluate(() => window.__recsMade) === 0, 'no browser recognition started');
    check(await a.page.evaluate(() => document.getElementById('whisper-status').textContent) === 'Whisper ready', '"Whisper ready" status updates through the hook');
    check(/hq/.test(await label(a.page)), 'mic label back to normal');
    // second dump in the same session reuses the worker and appends again
    // (the fake library module is loaded once per worker, so it returns the same words)
    await record(a.page, 600);
    await a.page.waitForFunction(() => document.getElementById('dump-textarea').value.split('oat').length === 3, null, {timeout:10000}).catch(()=>{});
    check(await box(a.page) === 'call mum buy oat milk and call the pharmacy buy oat milk and call the pharmacy', 'a second recording reuses the worker and appends too');
    check(a.net.workers.length === 1, 'worker reused');
    await a.ctx.close();
  }

  console.log('Whisper under the page policy applied to the worker itself (browsers/hosts that do that)');
  {
    const a = await openWhisper({ workerCsp: META_CSP });
    await record(a.page);
    await a.page.waitForFunction(() => document.getElementById('dump-textarea').value, null, {timeout:15000}).catch(()=>{});
    check(a.net.ortMjs === 1 && a.net.wasm === 1, 'runtime loader import and .wasm fetch allowed');
    check(await box(a.page) === 'buy oat milk and call the pharmacy', 'transcription completes under the index.html policy');
    check(cspProblems(a).length === 0, 'no CSP messages: ' + cspProblems(a).join(' | '));
    await a.ctx.close();
    // Control: the old policy blocks it, and the test notices
    const b = await openWhisper({ workerCsp: OLD_CSP });
    await record(b.page);
    await b.page.waitForFunction(() => document.getElementById('dump-voice-note'), null, {timeout:15000}).catch(()=>{});
    check(await box(b.page) === '' && /kept/.test(await note(b.page)), 'control: the old policy blocks the library, and the recording is kept');
    await b.ctx.close();
  }

  console.log('Whisper: model fails to load → recording kept, retry works');
  {
    const a = await openWhisper({ mode:'fail', seedText:'dentist' });
    await record(a.page);
    await a.page.waitForFunction(() => document.getElementById('dump-voice-note'), null, {timeout:15000}).catch(()=>{});
    check(/couldn't load/.test(await note(a.page)) && /kept/.test(await note(a.page)), 'plain message says what happened: ' + await note(a.page));
    check(await a.page.evaluate(() => !!document.getElementById('dump-voice-retry')), 'a "Try again" button is offered');
    check(await box(a.page) === 'dentist', 'box untouched');
    check((await a.toasts()).some(t => /Recording kept/.test(t)), 'toast says the recording is kept');
    check(!(await a.toasts()).some(t => /using basic voice/.test(t)), 'no "using basic voice" fallback toast');
    check(await a.page.evaluate(() => window.__recsMade) === 0, 'no one-shot browser recognition started after the recording ended');
    // second failure: still kept
    await a.page.evaluate(() => document.getElementById('dump-voice-retry').click());
    await a.page.waitForFunction(() => /still/.test((document.getElementById('dump-voice-note')||{}).textContent||''), null, {timeout:15000}).catch(()=>{});
    check(/still/.test(await note(a.page)) && /kept/.test(await note(a.page)), 'second failure: still kept, says so');
    // network back: tapping the mic retries the same recording
    a.net.mode = 'ok'; a.net.text = 'book the dentist';
    await tapMic(a.page);
    await a.page.waitForFunction(() => /book/.test(document.getElementById('dump-textarea').value), null, {timeout:15000}).catch(()=>{});
    check(await box(a.page) === 'dentist book the dentist', 'retry transcribes the kept recording: ' + JSON.stringify(await box(a.page)));
    check(await note(a.page) === '', 'note cleared after success');
    check(a.net.workers.length === 3, 'each failed worker was replaced for the next try');
    await a.ctx.close();
  }

  console.log('Whisper: worker file missing → kept; "Let it go" discards');
  {
    const a = await openWhisper({ workerStatus: 404 });
    await record(a.page);
    await a.page.waitForFunction(() => document.getElementById('dump-voice-note'), null, {timeout:15000}).catch(()=>{});
    check(/kept/.test(await note(a.page)), 'worker load failure keeps the recording');
    await a.page.evaluate(() => document.getElementById('dump-voice-discard').click());
    check(await note(a.page) === '' && /speak a brain dump/.test(await label(a.page)), 'let go clears it');
    await a.ctx.close();
  }

  console.log('Whisper: model hangs → timeout keeps the recording');
  {
    const a = await openWhisper({ mode:'hang' });
    await a.page.clock.install();
    await record(a.page);
    await a.page.waitForFunction(() => /downloading/.test(document.getElementById('dump-mic-label').textContent), null, {timeout:10000}).catch(()=>{});
    check(/downloading voice model… 50%/.test(await label(a.page)), 'progress shown: ' + await label(a.page));
    await a.page.clock.runFor(61000);
    await a.page.waitForFunction(() => document.getElementById('dump-voice-note'), null, {timeout:5000}).catch(()=>{});
    check(/took too long/.test(await note(a.page)) && /kept/.test(await note(a.page)), 'timeout message, recording kept: ' + await note(a.page));
    await a.ctx.close();
  }

  console.log('Whisper: tap while working stops but keeps the recording');
  {
    const a = await openWhisper({ mode:'hang' });
    await record(a.page);
    await a.page.waitForFunction(() => window._whisperTranscribing, null, {timeout:10000});
    await tapMic(a.page);
    check(/kept/.test(await note(a.page)), 'stopped — recording kept: ' + await note(a.page));
    await a.ctx.close();
  }

  /* ---------------- Basic voice ---------------- */
  // Scriptable fake recognition, installed before the app loads.
  const FAKE = () => {
    window.__recs = [];
    window.__opts = { noEnd:false, quickEnd:false, startThrows:false };
    class FakeRec {
      constructor(){ window.__recs.push(this); this.results = []; }
      start(){
        if(window.__opts.startThrows) throw new Error('nope');
        this.started = true;
        if(window.__opts.quickEnd){ setTimeout(() => this.onend && this.onend(), 5); return; }
        setTimeout(() => this.onaudiostart && this.onaudiostart(), 0);
      }
      stop(){ this.stopped = true; if(!window.__opts.noEnd) setTimeout(() => this.onend && this.onend(), 10); }
      abort(){ this.aborted = true; setTimeout(() => { this.onerror && this.onerror({error:'aborted'}); this.onend && this.onend(); }, 10); }
    }
    window.SpeechRecognition = window.webkitSpeechRecognition = FakeRec;
    const cur = () => window.__recs[window.__recs.length - 1];
    // list: [[text, isFinal], ...] = the full results list of the current run
    window.__say = (list) => {
      const r = cur(); const results = list.map(([t, f]) => { const x = [{transcript:t, confidence:.9}]; x.isFinal = f; return x; });
      r.onresult && r.onresult({ resultIndex: Math.max(0, results.length - 1), results });
    };
    window.__browserEnds = () => { const r = cur(); r.onend && r.onend(); };
    window.__error = (code) => { const r = cur(); r.onerror && r.onerror({error:code}); if(!window.__opts.noEnd) r.onend && r.onend(); };
  };
  async function openBasic(extra = {}){
    const a = await openApp(browser, srv.url, { state: makeState(), context: extra.context });
    // the fake must exist before the click; install on the live page
    await a.page.evaluate(FAKE);
    if(extra.ios) await a.page.evaluate(() => { Object.defineProperty(navigator, 'standalone', {value:true, configurable:true}); });
    await a.page.evaluate(() => window.Pace.showScreen('dump'));
    return a;
  }
  const listening = page => page.evaluate(() => window._isMicListening());

  console.log('Basic voice: long dump with automatic restarts');
  {
    const a = await openBasic();
    await a.page.clock.install();
    await a.page.evaluate(() => { document.getElementById('dump-textarea').value = 'groceries'; });
    await tapMic(a.page);
    await a.page.clock.runFor(100);
    await a.page.evaluate(() => window.__say([['I need to call the bank', true]]));
    for(let i = 0; i < 6; i++){            // ~3 minutes of talking, browser ending runs on its own
      await a.page.clock.runFor(30000);
      await a.page.evaluate(() => window.__browserEnds());
      await a.page.clock.runFor(100);
      await a.page.evaluate((i) => window.__say([['part ' + i, true]]), i);
    }
    check(await listening(a.page), 'still listening after 3 minutes (no 45 s cut-off)');
    check(await a.page.evaluate(() => window.__recs.length) === 7, 'restarted after each browser-initiated end');
    await a.page.evaluate(() => window.__say([['and the', false]]));
    await tapMic(a.page);
    await a.page.clock.runFor(100);
    check(!(await listening(a.page)), 'tap stops');
    check(await box(a.page) === 'groceries I need to call the bank part 0 part 1 part 2 part 3 part 4 part 5 and the', 'everything kept, in order: ' + JSON.stringify(await box(a.page)));
    check(await a.page.evaluate(() => window.__recs.length) === 7, 'no restart after the user stopped');
    await a.ctx.close();
  }

  console.log('Basic voice: long silence stops; a browser that never fires onend still resets');
  {
    const a = await openBasic();
    await a.page.clock.install();
    await a.page.evaluate(() => { window.__opts.noEnd = true; });
    await tapMic(a.page);
    await a.page.clock.runFor(100);
    await a.page.evaluate(() => window.__say([['hello', true]]));
    await a.page.clock.runFor(60000);
    check(await listening(a.page), 'a 60 s pause does not stop it');
    await a.page.evaluate(() => window.__say([['still here', true]]));
    await a.page.clock.runFor(60000);
    check(await listening(a.page), 'talking again resets the idle clock');
    await a.page.clock.runFor(40000);
    check(!(await listening(a.page)), 'stops after a long quiet stretch even without onend');
    check(/quiet stretch/.test(await note(a.page)), 'says why: ' + await note(a.page));
    check(await box(a.page) === 'hello still here', 'text kept');
    await a.ctx.close();
  }

  console.log('Basic voice: user tap with a browser that never fires onend');
  {
    const a = await openBasic();
    await a.page.evaluate(() => { window.__opts.noEnd = true; });
    await tapMic(a.page);
    await a.page.evaluate(() => window.__say([['one thing', true]]));
    await tapMic(a.page);
    await a.page.waitForTimeout(3000);
    check(!(await listening(a.page)) && await note(a.page) === '', 'safety net resets the button quietly');
    await a.ctx.close();
  }

  console.log('Basic voice: cumulative final results (Android Chrome)');
  {
    const a = await openBasic();
    await tapMic(a.page);
    await a.page.evaluate(() => {
      window.__say([['I', true]]);
      window.__say([['I', true], ['I need', true]]);
      window.__say([['I', true], ['I need', true], ['I need to', true]]);
      window.__say([['I', true], ['I need', true], ['I need to', true], ['I need to buy milk', true]]);
    });
    check(await box(a.page) === 'I need to buy milk', 'no repeated words: ' + JSON.stringify(await box(a.page)));
    // normal (non-cumulative) continuous results join properly, with interim at the end
    await a.page.evaluate(() => window.__browserEnds());
    await a.page.waitForTimeout(50);
    await a.page.evaluate(() => {
      window.__say([['call the bank', true], [' and book', false]]);
      window.__say([['call the bank', true], [' and book PT', true], ['tomorrow', false]]);
    });
    check(await box(a.page) === 'I need to buy milk call the bank and book PT tomorrow', 'by-index transcript: ' + JSON.stringify(await box(a.page)));
    // interim repeating the finals (same quirk) shows once
    await a.page.evaluate(() => window.__say([['call the bank', true], [' and book PT', true], ['call the bank and book PT tomorrow', false]]));
    check(await box(a.page) === 'I need to buy milk call the bank and book PT tomorrow', 'interim that repeats finals is not doubled');
    // a corrected last word replaces it; a results list that starts over is added, never lost
    await a.page.evaluate(() => window.__browserEnds());
    await a.page.waitForTimeout(50);
    await a.page.evaluate(() => { window.__say([['need to by', true]]); window.__say([['need to buy bread', true]]); });
    check(await box(a.page) === 'I need to buy milk call the bank and book PT tomorrow need to buy bread', 'correction replaces: ' + JSON.stringify(await box(a.page)));
    await a.page.evaluate(() => window.__say([['feed the cat', true]]));
    check((await box(a.page)).endsWith('need to buy bread feed the cat'), 'reset list appends');
    // unit-level checks of the transcript builder
    const t = await a.page.evaluate(() => {
      const mk = (l) => l.map(([t, f]) => { const x = [{transcript:t}]; x.isFinal = f; return x; });
      const T = window.__paceVoice.transcriptFromResults;
      return [ T(mk([['hello world', true], [' how are you', true]])).final,
               T(mk([['okay', true], ['okay', true]])).final,
               T(mk([['buy milk', true], ['buy milk', true], ['buy milk and eggs', true]])).final,
               T(mk([['so', true], ['something else', true]])).final ];
    });
    check(t[0] === 'hello world how are you', 'joins normal finals: ' + t[0]);
    check(t[1] === 'okay', 'identical repeat collapses: ' + t[1]);
    check(t[2] === 'buy milk and eggs', 'repeat then cumulative: ' + t[2]);
    check(t[3] === 'so something else', 'prefix only at a word boundary: ' + t[3]);
    await a.ctx.close();
  }

  console.log('Basic voice: typing while listening is preserved');
  {
    const a = await openBasic();
    await a.page.evaluate(() => { document.getElementById('dump-textarea').value = 'groceries'; });
    await tapMic(a.page);
    await a.page.evaluate(() => window.__say([['call the', false]]));
    check(await box(a.page) === 'groceries call the', 'interim shows at the end while not typing');
    await a.page.click('#dump-textarea');
    await a.page.evaluate(() => { const t = document.getElementById('dump-textarea'); t.setSelectionRange(t.value.length, t.value.length); });
    await a.page.keyboard.type(', laundry');
    await a.page.evaluate(() => window.__say([['call the bank', false]]));
    await a.page.keyboard.type(' and cat food');
    await a.page.evaluate(() => window.__say([['call the bank', true]]));
    const v = await box(a.page);
    check(v.includes('groceries') && v.includes(', laundry and cat food'), 'typed text kept: ' + JSON.stringify(v));
    check(v.split('call the').length === 2 && v.endsWith('call the bank'), 'spoken words appear once, after the typing: ' + JSON.stringify(v));
    await a.page.evaluate(() => window.__say([['call the bank', true], ['and the vet', false]]));
    check(/“…and the vet”/.test(await label(a.page)), 'while typing, live words show under the mic instead');
    await a.page.keyboard.type('!');
    await tapMic(a.page);
    await a.page.waitForTimeout(100);
    check(/!/.test(await box(a.page)), 'last keystroke kept');
    await a.ctx.close();
  }

  console.log('Basic voice: error messages');
  const cases = [
    ['not-allowed', /needs the microphone/],
    ['service-not-allowed', /switched off on this device/],
    ['audio-capture', /Couldn't hear the microphone/],
    ['network', /needs an internet connection/],
    ['aborted', /interrupted/],
    ['language-not-supported', /language/],
    ['something-new', /stopped unexpectedly/],
  ];
  for(const [code, re] of cases){
    const a = await openBasic();
    await tapMic(a.page);
    await a.page.evaluate(() => window.__say([['keep me', true]]));
    await a.page.evaluate((c) => window.__error(c), code);
    await a.page.waitForTimeout(30);
    const n = await note(a.page);
    check(re.test(n) && !/isn.t supported/.test(n) && !(await listening(a.page)) && await box(a.page) === 'keep me', `${code}: ${n}`);
    await a.ctx.close();
  }
  {
    const a = await openBasic();
    await tapMic(a.page);
    await a.page.evaluate(() => window.__error('no-speech'));
    await a.page.waitForTimeout(30);
    check(await listening(a.page) && await a.page.evaluate(() => window.__recs.length) === 2 && await note(a.page) === '', 'no-speech: quietly keeps listening');
    await a.ctx.close();
  }

  console.log('Basic voice: iPhone installed app');
  const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  {
    const a = await openBasic({ context:{ userAgent: IPHONE_UA }, ios:true });
    await tapMic(a.page);
    await a.page.evaluate(() => window.__error('not-allowed'));
    await a.page.waitForTimeout(30);
    check(/installed app/.test(await note(a.page)) && /High-quality voice/.test(await note(a.page)) && /dictate/.test(await note(a.page)), 'not-allowed in the installed app points to HQ voice and dictation: ' + await note(a.page));
    await a.ctx.close();
  }
  {
    const a = await openBasic({ context:{ userAgent: IPHONE_UA }, ios:true });
    await a.page.evaluate(() => { window.__opts.quickEnd = true; window.__recs.length = 0; });
    await tapMic(a.page);
    await a.page.waitForTimeout(300);
    check(!(await listening(a.page)) && await a.page.evaluate(() => window.__recs.length) === 3, 'runs that end at once without hearing anything stop after 3 tries (no endless loop)');
    check(/High-quality voice/.test(await note(a.page)), 'and point to HQ voice / dictation');
    await a.ctx.close();
  }
  {
    const a = await openBasic({ context:{ userAgent: IPHONE_UA }, ios:true });
    await a.page.evaluate(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
    await tapMic(a.page);
    check(/High-quality voice/.test(await note(a.page)) && /dictat/.test(await note(a.page)), 'no recognition at all: guidance instead of a dead button');
    await a.ctx.close();
  }
} catch(e){
  failures++; console.log('  FAIL threw: ' + (e && e.stack || e));
} finally {
  await browser.close(); await srv.close();
}
if(failures){ console.log(`voice: ${failures} FAILED`); process.exit(1); }
console.log('voice: all passed');
