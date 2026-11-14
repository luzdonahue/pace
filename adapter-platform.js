/* ===== FEATURE 3 — GENTLE POMODORO ===== */
(function(){
'use strict';

var _state = null; // {taskId, name, endTime, pausedAt, paused, mins, running}
var _interval = null;

function tick(){
  if(!_state || !_state.running) return;
  if(_state.paused) return;
  var now = Date.now();
  var rem = Math.max(0, Math.round((_state.endTime - now)/1000));
  _state.remaining = rem;
  // Light repaint: update the live pill text in place instead of rebuilding the
  // whole mosaic every second (full renders still happen on start/stop/finish).
  var livePill = document.querySelector('.tile-timer-pill.tile-timer-live[data-timer-task="'+_state.taskId+'"]');
  if(livePill){
    var mm=Math.floor(rem/60), ss=rem%60;
    livePill.textContent = (_state.paused?'⏸ ':'⏱ ')+mm+':'+(ss<10?'0':'')+ss;
  }
  // update drawer status
  updateDrawerStatus();
  if(rem <= 0){
    finish();
  }
}

function finish(){
  clearInterval(_interval);
  _interval = null;
  var taskId = _state ? _state.taskId : null;
  var mins = _state ? _state.mins : 0;
  if(taskId && window.Pace){
    var prevMins = (window.Pace.store.get().tasks.find(function(t){return t.id===taskId;})||{}).minutesGiven || 0;
    window.Pace.store.updateTask(taskId, {minutesGiven: prevMins + mins});
  }
  _state = null;
  if(window.PaceHaptics) window.PaceHaptics.play('timerEnd');
  if(window.Pace && window.Pace.showToast) window.Pace.showToast('Time. Stopping is allowed — it counts.');
  if(window.Pace && window.Pace.renderToday) window.Pace.renderToday();
  updateDrawerStatus();
}

function updateDrawerStatus(){
  var el = document.getElementById('dr-timer-status');
  if(!el) return;
  if(!_state || !_state.running){
    el.textContent='';
    return;
  }
  var rem = _state.remaining||0;
  var mm=Math.floor(rem/60); var ss=rem%60;
  var openId = getOpenTaskId();
  if(openId && openId === _state.taskId){
    el.textContent = (_state.paused?'Paused: ':'Running: ')+mm+':'+(ss<10?'0':'')+ss;
  } else if(_state.running){
    el.textContent = 'Timer running for another task';
  } else {
    el.textContent='';
  }
}

var PaceTimer = {
  start: function(taskId, name, mins){
    if(_state && _state.running && _state.taskId !== taskId){
      if(window.Pace && window.Pace.showToast) window.Pace.showToast('Switched the timer to 「'+name+'」');
    }
    clearInterval(_interval);
    var now = Date.now();
    _state = {taskId:taskId, name:name, mins:mins, running:true, paused:false, endTime:now+mins*60*1000, remaining:mins*60};
    _interval = setInterval(tick, 1000);
    if(window.Pace && window.Pace.renderToday) window.Pace.renderToday();
    updateDrawerStatus();
  },
  stop: function(){
    clearInterval(_interval); _interval=null; _state=null;
    if(window.Pace && window.Pace.renderToday) window.Pace.renderToday();
    updateDrawerStatus();
  },
  togglePause: function(){
    if(!_state) return;
    if(_state.paused){
      _state.endTime = Date.now() + _state.remaining * 1000;
      _state.paused = false;
    } else {
      _state.paused = true;
    }
    if(window.Pace && window.Pace.renderToday) window.Pace.renderToday();
    updateDrawerStatus();
  },
  state: function(){ return _state ? Object.assign({}, _state) : null; }
};

window.PaceTimer = PaceTimer;

/* --- Drawer timer buttons --- */
var btn10 = document.getElementById('dr-timer-10');
var btn25 = document.getElementById('dr-timer-25');
/* The drawer's task by ID (two tasks can share a name). */
function getOpenTaskId(){
  return window._getOpenTaskId ? (window._getOpenTaskId() || null) : null;
}
function getOpenTaskName(){
  var id = getOpenTaskId();
  var state = (id && window.Pace) ? window.Pace.store.get() : null;
  var t = state ? state.tasks.find(function(x){ return x.id===id; }) : null;
  if(t) return t.name;
  var drName = document.getElementById('dr-name');
  return drName ? drName.textContent : '';
}
if(btn10){
  btn10.addEventListener('click', function(){
    var tid = getOpenTaskId();
    if(!tid) return;
    PaceTimer.start(tid, getOpenTaskName(), 10);
    updateDrawerStatus();
  });
}
if(btn25){
  btn25.addEventListener('click', function(){
    var tid = getOpenTaskId();
    if(!tid) return;
    PaceTimer.start(tid, getOpenTaskName(), 25);
    updateDrawerStatus();
  });
}

// Update drawer status when drawer opens
document.addEventListener('click', function(e){
  if(e.target.closest('#drawer')) {
    setTimeout(updateDrawerStatus, 50);
  }
});

})();


/* ===== GENTLE HAPTICS =====
   Neurodivergent-friendly principles:
   - short and soft (6-26ms pulses), predictable, semantic
   - celebration > alert: completions get the richest pattern
   - NEVER vibrates for errors or warnings — calm is the baseline
   - throttled so feedback can't stack into noise */
(function(){
  var PATTERNS = {
    tick:       [6],               // small selection (pills, priority steps)
    select:     [10],              // committing a choice (merge, do-now)
    done:       [12, 70, 22],      // task complete — soft double heartbeat
    release:    [10, 50, 10],      // letting go / sending to someday
    timerStart: [12],
    timerEnd:   [14, 80, 14, 80, 26], // gentle landing, slightly rising
    breakdown:  [8, 40, 8]         // making something smaller
  };
  var lastAt = 0;
  function supported(){ return typeof navigator !== 'undefined' && 'vibrate' in navigator; }
  function enabled(){ return supported() && localStorage.getItem('pace.haptics') !== '0'; }
  function play(name){
    if(!enabled()) return;
    var now = Date.now();
    if(now - lastAt < 250) return; // never stack buzzes
    lastAt = now;
    try { navigator.vibrate(PATTERNS[name] || PATTERNS.tick); } catch(e){}
  }
  window.PaceHaptics = { play: play, enabled: enabled, supported: supported };

  function updateHapticsUI(){
    var tog = document.getElementById('haptics-toggle');
    var knob = document.getElementById('haptics-knob');
    var stat = document.getElementById('haptics-status');
    var on = localStorage.getItem('pace.haptics') !== '0';
    if(tog){
      tog.setAttribute('aria-checked', on ? 'true' : 'false');
      tog.style.background = on ? 'var(--selfc-hi, #D4537E)' : 'var(--rule)';
    }
    if(knob) knob.style.transform = on ? 'translateX(18px)' : 'translateX(0)';
    if(stat){
      stat.textContent = !supported() ? 'Not available on this device — visuals carry the feeling instead'
                       : on ? 'On — soft taps for done, sort, and release' : 'Off';
      stat.style.color = on && supported() ? 'var(--creat-hi)' : 'var(--ink-faint)';
    }
  }
  window.toggleHaptics = function(){
    var on = localStorage.getItem('pace.haptics') !== '0';
    localStorage.setItem('pace.haptics', on ? '0' : '1');
    updateHapticsUI();
    if(!on) play('select'); // a little hello when turning on
  };
  updateHapticsUI();
  // Wired here, not with an inline onclick: the page CSP (script-src 'self') blocks inline handlers.
  var hapTog = document.getElementById('haptics-toggle');
  if(hapTog) hapTog.addEventListener('click', window.toggleHaptics);

  /* --- wiring via delegation (no edits inside other modules) --- */
  function hap(name){ return function(){ play(name); }; }
  document.addEventListener('click', function(e){
    var t = e.target;
    if(t.closest('#dr-done, .dr-btn') && /done/i.test((t.closest('.dr-btn')||{}).textContent||'')) play('done');
    else if(t.closest('#sort-do-now')) play('select');
    else if(t.closest('#sort-letgo') || (t.closest('button') && /let go/i.test((t.closest('button')||{}).textContent||''))) play('release');
    else if(t.closest('.prio-seg, .dr-pill, .ci-fpill, .ob-cat-pill')) play('tick');
    else if(t.closest('#merge-btn-merge')) play('select');
    else if(t.closest('#stale-nudge-break') || t.closest('#bd-confirm')) play('breakdown');
    else if(t.closest('.pop-label')) play('select'); // bring cloud back
    else if(t.closest('.tile-timer-pill')) play('timerStart');
  }, true);

  /* timer end haptic fires from the timer module's own finish() */
})();


/* ===== WHISPER MODULE — runs in a Web Worker so the UI never freezes =====
   The worker is the real same-origin file whisper-worker.js, loaded as a module
   worker (a blob: worker is blocked by the page CSP's worker-src 'self').
   transcribe() never throws the recording away: on any failure it rejects with an
   Error whose .code says why ('load' | 'timeout' | 'transcribe' | 'decode' |
   'cancelled') and the caller keeps the blob so the user can retry. */
(function(){
  var WORKER_URL = new URL('./whisper-worker.js', import.meta.url);
  var LOAD_IDLE_MS = 60000;          // no word from the worker for this long while loading = stuck
  var TRANSCRIBE_BASE_MS = 90000;    // plus 3x the audio length once the model is loaded

  var worker = null;
  function getWorker(){
    if(worker) return worker;
    worker = new Worker(WORKER_URL, {type:'module'});
    return worker;
  }
  function dropWorker(){
    if(worker){ try{ worker.terminate(); }catch(e){} worker = null; }
  }
  function fail(code, msg){ var e = new Error(msg || code); e.code = code; return e; }

  // Explicit hook for the settings screen: adapter-ai.js listens for this event
  // (updateWhisperUI lives in that module's scope, not here).
  function announce(state){
    try{ document.dispatchEvent(new CustomEvent('pace:whisper-status', {detail:{state:state}})); }catch(e){}
  }

  async function decodeTo16kMono(blob){
    var arrayBuf = await blob.arrayBuffer();
    var Ctx = window.AudioContext || window.webkitAudioContext;
    var audioCtx = new Ctx({ sampleRate: 16000 });
    var decoded;
    try { decoded = await audioCtx.decodeAudioData(arrayBuf); }
    finally { try { audioCtx.close(); } catch(e){} }
    var nCh = decoded.numberOfChannels, len = decoded.length;
    var mono = new Float32Array(len);
    for(var ch=0; ch<nCh; ch++){
      var d = decoded.getChannelData(ch);
      for(var i=0;i<len;i++){ mono[i]+=d[i]; }
    }
    if(nCh>1){ for(var j=0;j<len;j++){ mono[j]/=nCh; } }
    return mono;
  }

  var _activeReject = null;
  window.PaceWhisper = {
    enabled: function(){ return localStorage.getItem('pace.whisper') === '1'; },
    ready: function(){ return !!window.__whisperReady; },
    cancel: function(){
      dropWorker();
      if(_activeReject){ var r = _activeReject; _activeReject = null; r(fail('cancelled')); }
    },
    transcribe: function(blob, onProgress){
      return new Promise(function(resolve, reject){
        var settled = false, timer = null;
        function done(err, text){
          if(settled) return; settled = true; clearTimeout(timer); _activeReject = null;
          if(err){
            // A stuck or broken worker is replaced on the next attempt.
            if(err.code === 'load' || err.code === 'timeout'){ dropWorker(); announce('failed'); }
            reject(err);
          } else resolve(text);
        }
        function arm(ms, code){ clearTimeout(timer); timer = setTimeout(function(){ done(fail(code || 'timeout')); }, ms); }
        _activeReject = function(err){ done(err); };
        arm(LOAD_IDLE_MS);
        decodeTo16kMono(blob).then(function(mono){
          if(settled) return;
          var secs = mono.length / 16000;
          var w;
          try { w = getWorker(); }
          catch(e){ done(fail('load', 'worker could not start: ' + (e && e.message))); return; }
          announce('loading');
          w.onmessage = function(e){
            var m = e.data || {};
            if(m.type === 'started'){ arm(LOAD_IDLE_MS); }
            else if(m.type === 'csp'){ try{ console.warn('[Pace voice] blocked by the content security policy: ' + m.directive + ' ' + m.blocked); }catch(e){} }
            else if(m.type === 'progress'){
              arm(LOAD_IDLE_MS); // still downloading — keep waiting
              if(onProgress) onProgress('downloading voice model… ' + m.pct + '%');
            }
            else if(m.type === 'ready'){
              window.__whisperReady = true; announce('ready');
              arm(TRANSCRIBE_BASE_MS + secs * 3000);
            }
            else if(m.type === 'status'){ if(onProgress) onProgress('transcribing…'); }
            else if(m.type === 'result'){
              window.__whisperReady = true; announce('ready');
              done(null, m.text || '');
            }
            else if(m.type === 'error'){
              done(fail(m.stage === 'transcribe' ? 'transcribe' : 'load', m.msg));
            }
          };
          w.onerror = function(ev){
            if(ev && ev.preventDefault) ev.preventDefault();
            done(fail('load', 'worker failed' + (ev && ev.message ? ': ' + ev.message : '')));
          };
          w.postMessage({type:'transcribe', audio: mono}, [mono.buffer]);
        }).catch(function(err){
          done(fail('decode', String(err && err.message || err)));
        });
      });
    }
  };
})();
