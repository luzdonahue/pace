import { store, storageAdapter, loadSampleData, sanitizeState } from './core-store.js';
import { CAT, catCls, escHtml, timeOfDay, guessCategory, parseDump, buildDumpPrompt, rolloverTasks, dateStr, extractJsonItems, dumpSchema } from './core-logic.js';
import { inferWeights, checkinForDay } from './core-rank.js';
import { aliasOpenTasks, prepareDumpItems, isOpen, wordingNotes } from './core-match.js';
import { showScreen, showToast, applyCheckinGreeting } from './ui-shell.js';
import { renderToday, openDrawer, closeDrawer, _openTaskId } from './ui-today.js';
import { checkStaleTop } from './ui-checkin.js';

/* ===== DUMP SCREEN ===== */

/* ---- Mic ----
   Two voice paths, one rule: whatever the user says ends up in the dump box,
   appended after what is already there, and nothing they said is thrown away.
   - HQ voice (Whisper, Settings toggle): record → transcribe in a worker. If the
     model can't load or times out, the recording is kept and the mic offers a retry.
   - Basic voice (browser speech recognition): listens until the user taps stop,
     restarting quietly when the browser ends a session on its own. */
var _micRec = null;          // current basic-voice session object (see startBasicVoice)
var _micListening = false;
// Read-only view for other script blocks (IIFE scopes don't cross <script> boundaries)
window._isMicListening = function(){ return _micListening; };

var VOICE_IDLE_MS = 90000;   // basic voice: stop after this long with nothing heard
var VOICE_STOP_GRACE_MS = 2500; // after stop(), give the browser this long to fire onend

function micEls(){
  return { btn: document.getElementById('dump-mic'), lbl: document.getElementById('dump-mic-label'), ta: document.getElementById('dump-textarea') };
}
function defaultMicLabel(){
  return (window.PaceWhisper && window.PaceWhisper.enabled()) ? 'or speak a brain dump (hq)' : 'or speak a brain dump';
}
function resetMicUI(){
  var el = micEls();
  if(el.btn) el.btn.classList.remove('listening','recording');
  if(el.lbl) el.lbl.textContent = _whisperPending ? 'recording kept — tap to try again' : defaultMicLabel();
  _micListening = false;
  _micRec = null;
  window._whisperRecording = false;
  window._whisperTranscribing = false;
  window._whisperStream = null;
}

/* A small note under the mic for things a 2-second toast is too short for:
   the kept-recording retry, and "basic voice can't run here" guidance. */
function voiceNote(text, actions){
  var btn = micEls().btn, wrap = btn && btn.closest('.mic-wrap');
  var note = document.getElementById('dump-voice-note');
  if(!text){ if(note) note.remove(); return; }
  if(!note){
    note = document.createElement('div');
    note.id = 'dump-voice-note';
    note.setAttribute('role','status');
    note.style.cssText = 'font-size:13px;line-height:1.45;color:var(--ink-soft);background:var(--paper-warm);border-radius:12px;padding:10px 12px;margin:4px 0 8px;';
    if(wrap && wrap.parentNode) wrap.parentNode.insertBefore(note, wrap.nextSibling);
    else document.body.appendChild(note);
  }
  note.textContent = text;
  (actions||[]).forEach(function(a){
    var b = document.createElement('button');
    b.type = 'button'; b.id = a.id; b.textContent = a.label;
    b.style.cssText = 'margin:8px 10px 0 0;min-height:36px;padding:6px 12px;border-radius:18px;border:.5px solid var(--rule);background:var(--paper);color:var(--ink);font:inherit;cursor:pointer;';
    b.addEventListener('click', a.onClick);
    note.appendChild(document.createElement('br'));
    note.appendChild(b);
  });
}

/* Append text to the dump box after whatever is there now (typed or spoken),
   keeping the user's caret/selection if they are typing. */
function sepFor(existing){ return existing && !/\s$/.test(existing) ? ' ' : ''; }
function setBoxValue(ta, value){
  var focused = document.activeElement === ta;
  var s = ta.selectionStart, e = ta.selectionEnd;
  ta.value = value;
  if(focused){ try{ ta.setSelectionRange(Math.min(s, value.length), Math.min(e, value.length)); }catch(err){} }
}
function appendToDump(text){
  var ta = micEls().ta;
  text = String(text || '').trim();
  if(!ta || !text) return;
  setBoxValue(ta, ta.value + sepFor(ta.value) + text);
}

function isIOS(){
  var ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}
function isInstalledIOSApp(){
  return isIOS() && (navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches));
}
var IOS_APP_VOICE_MSG = "On iPhone, basic voice often can't run inside the installed app. Turn on High-quality voice in Settings, or tap the 🎤 key on your keyboard to dictate straight into the box.";

/* ---------- HQ voice (Whisper) ---------- */
var _whisperPending = null;   // {blob, tries} — a recording we have not turned into text yet

function whisperFailMessage(code, again){
  if(code === 'timeout') return again
    ? "The voice model is still taking too long. Your recording is kept — try again on wifi, or type it in for now."
    : "The voice model took too long. Your recording is kept — tap the mic to try again.";
  if(code === 'transcribe' || code === 'decode') return again
    ? "Still couldn't turn that recording into words. It's kept here until you discard it."
    : "Couldn't turn that recording into words. It's kept — tap the mic to try again.";
  return again
    ? "The voice model still couldn't load — it needs an internet connection the first time. Your recording is kept until you discard it."
    : "The voice model couldn't load — it needs an internet connection the first time. Your recording is kept — tap the mic to try again.";
}
function keepRecording(blob, code){
  var again = !!(_whisperPending && _whisperPending.blob === blob);
  _whisperPending = { blob: blob, tries: again ? _whisperPending.tries + 1 : 1 };
  var msg = code === 'cancelled' ? "Stopped. Your recording is kept — tap the mic to transcribe it, or let it go."
    : code === 'away' ? "You stepped away mid-recording, so it stopped there. It's kept — tap the mic to turn it into words, or let it go."
    : whisperFailMessage(code, again);
  showToast(code === 'cancelled' || code === 'away' ? 'Stopped — recording kept' : 'Recording kept — nothing lost');
  resetMicUI();
  voiceNote(msg, [
    { id:'dump-voice-retry', label:'Try again', onClick: function(){ whisperTranscribe(_whisperPending && _whisperPending.blob); } },
    { id:'dump-voice-discard', label:'Let it go', onClick: function(){ _whisperPending = null; voiceNote(''); resetMicUI(); showToast('Let go — no harm done'); } }
  ]);
}
function whisperTranscribe(blob){
  if(!blob) return;
  var el = micEls();
  voiceNote('');
  window._whisperRecording = false;
  window._whisperTranscribing = true;
  if(el.btn){ el.btn.classList.remove('listening'); el.btn.classList.add('recording'); }
  if(el.lbl){ el.lbl.textContent = 'working on it… tap to stop'; }
  window.PaceWhisper.transcribe(blob, function(progressMsg){
    if(el.lbl && window._whisperTranscribing){ el.lbl.textContent = progressMsg + ' · tap to stop'; }
  }).then(function(text){
    window._whisperTranscribing = false;
    _whisperPending = null;
    if(text && text.trim()){ appendToDump(text); }
    else { showToast("Didn't catch any words that time — want to try again?"); }
    resetMicUI();
  }).catch(function(err){
    window._whisperTranscribing = false;
    keepRecording(blob, (err && err.code) || 'load');
  });
}
/* Each tap that starts HQ recording is one attempt. Tapping again while the browser's
   permission prompt is still open cancels that attempt: when the prompt answers later,
   a cancelled attempt only stops its microphone stream and does nothing else. */
var _whisperAttempt = 0;
function stopStream(stream){ try{ stream.getTracks().forEach(function(t){ t.stop(); }); }catch(e){} }
function cancelWhisperAttempt(){ _whisperAttempt++; resetMicUI(); }
function whisperStartRecording(){
  var el = micEls();
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined'){
    showToast("This browser can't record for HQ voice");
    voiceNote("This browser can't record audio for High-quality voice. Turn it off in Settings to use basic voice, or use your keyboard's 🎤 dictation key.");
    return;
  }
  voiceNote('');
  var attempt = ++_whisperAttempt;
  window._whisperRecording = true;
  if(el.btn){ el.btn.classList.add('listening'); }
  if(el.lbl){ el.lbl.textContent = 'listening — tap when done'; }
  navigator.mediaDevices.getUserMedia({audio:true}).then(function(stream){
    if(attempt !== _whisperAttempt || !window._whisperRecording){ stopStream(stream); return; } // cancelled meanwhile
    window._whisperStream = stream;
    var chunks = [];
    var mr = new MediaRecorder(stream);
    window._whisperMR = mr;
    mr.ondataavailable = function(e){ if(e.data && e.data.size > 0) chunks.push(e.data); };
    mr.onstop = function(){
      stopStream(stream);
      if(window._whisperMR === mr) window._whisperMR = null;
      var blob = new Blob(chunks, {type: mr.mimeType || 'audio/webm'});
      if(!blob.size){ resetMicUI(); if(!mr.__paceAway) showToast("Didn't catch any audio — want to try again?"); return; }
      // Left the dump screen mid-recording: keep the audio for when they come back.
      if(mr.__paceAway){ keepRecording(blob, 'away'); return; }
      whisperTranscribe(blob);
    };
    mr.start(1000); // gather data every second, so an interruption still leaves audio
  }).catch(function(){
    if(attempt !== _whisperAttempt) return; // a cancelled attempt says nothing
    showToast("Pace needs the microphone — you can allow it in the browser's site settings");
    resetMicUI();
  });
}

/* ---------- Basic voice (browser speech recognition) ----------
   The transcript of one recognition run is rebuilt from the full results list
   on every event (by index, never "append what's new"), which also absorbs the
   Android Chrome quirk where each final result repeats everything before it. */
function joinPieces(a, b){
  if(!a) return b; if(!b) return a;
  return /\s$/.test(a) || /^\s/.test(b) ? a + b : a + ' ' + b;
}
function norm(s){ return String(s||'').trim().replace(/\s+/g,' ').toLowerCase(); }
function transcriptFromResults(results){
  var fin = '', interim = '';
  for(var i = 0; i < results.length; i++){
    var r = results[i]; if(!r || !r[0]) continue;
    var t = String(r[0].transcript || '');
    if(!t.trim()) continue;
    if(r.isFinal){
      var nf = norm(fin), nt = norm(t);
      // Cumulative final ("I need" then "I need to"): replace instead of repeating.
      if(nf && (nt === nf || (nt.indexOf(nf) === 0 && nt.charAt(nf.length) === ' '))) fin = t.trim();
      else if(nf && nf.slice(-nt.length) === nt && (nf.length === nt.length || nf.charAt(nf.length - nt.length - 1) === ' ')) { /* exact repeat of what we have */ }
      else fin = joinPieces(fin, t);
    } else {
      interim = joinPieces(interim, t);
    }
  }
  // Same quirk for interim results that already contain the finals.
  var ni = norm(interim), nf2 = norm(fin);
  if(nf2 && ni.indexOf(nf2) === 0) interim = interim.trim().slice(fin.trim().length);
  return { final: fin.trim(), interim: interim.trim() };
}

function basicVoiceErrorMessage(code){
  switch(code){
    case 'not-allowed':
      return isInstalledIOSApp() ? IOS_APP_VOICE_MSG : "Pace needs the microphone for voice — you can allow it in the browser's site settings.";
    case 'service-not-allowed':
      return isIOS() ? IOS_APP_VOICE_MSG : "Speech recognition is switched off on this device. Your keyboard's 🎤 dictation key may still work.";
    case 'audio-capture':
      return "Couldn't hear the microphone — another app might be using it. Check it, then tap the mic to try again.";
    case 'network':
      return "Basic voice needs an internet connection. What it heard so far is in the box — try again when you're back online.";
    case 'aborted':
      return "Listening was interrupted. What it heard so far is in the box — tap the mic to carry on.";
    case 'language-not-supported':
      return "Voice doesn't support your language setting here yet — your keyboard's 🎤 dictation key might.";
    default:
      return "Voice stopped unexpectedly. What it heard so far is in the box — tap the mic to carry on.";
  }
}

function startBasicVoice(SpeechRec){
  var el = micEls(); var ta = el.ta;
  voiceNote('');
  var sess = {
    stopping: false,      // user tapped stop (or idle stop) — don't restart
    ended: false,
    rec: null,
    written: '',          // final text of the current run already placed in the box
    tail: '',             // live (interim) text currently shown at the end of the box, incl. separator
    lastActivity: Date.now(),
    heardAnything: false, // any audio/result in this whole session
    quickEnds: 0,         // consecutive runs that ended without hearing anything
    runStartedAt: 0,
    watchdog: null,
    stopTimer: null
  };
  _micRec = sess;
  _micListening = true;
  if(el.btn){ el.btn.classList.add('listening'); }
  if(el.lbl){ el.lbl.textContent = 'listening — tap to stop'; }

  function removeTail(){
    if(!sess.tail) return;
    var v = ta.value;
    if(v.slice(-sess.tail.length) === sess.tail) setBoxValue(ta, v.slice(0, -sess.tail.length));
    else { var k = v.lastIndexOf(sess.tail); if(k >= 0) setBoxValue(ta, v.slice(0, k) + v.slice(k + sess.tail.length)); }
    sess.tail = '';
  }
  function showInterim(text){
    removeTail();
    if(!text) { if(el.lbl && _micListening) el.lbl.textContent = 'listening — tap to stop'; return; }
    if(document.activeElement === ta){
      // The user is typing: don't move their text around — show the live words under the mic.
      if(el.lbl) el.lbl.textContent = '“…' + text.slice(-40) + '”';
      return;
    }
    sess.tail = sepFor(ta.value) + text;
    setBoxValue(ta, ta.value + sess.tail);
  }
  // Words already placed in the box are never taken back out.
  function commitFinal(fin){
    var w = sess.written;
    if(!fin || fin === w) return;
    if(w && norm(w).indexOf(norm(fin)) >= 0) return;   // a repeat of what we already have
    removeTail();
    if(fin.indexOf(w) === 0){
      var delta = fin.slice(w.length);
      if(!w) appendToDump(delta);
      else setBoxValue(ta, ta.value + delta);
    } else {
      var cp = 0, a = w.toLowerCase(), b = fin.toLowerCase();
      while(cp < a.length && cp < b.length && a[cp] === b[cp]) cp++;
      var v = ta.value;
      if(cp >= Math.max(3, w.length * 0.6) && v.slice(-w.length) === w){
        // The browser corrected its last words ("to by" → "to buy milk"), and the
        // user hasn't touched them: swap in the corrected version.
        setBoxValue(ta, v.slice(0, v.length - w.length) + fin);
      } else {
        // The browser started its list over: this is new speech — add it.
        appendToDump(fin);
      }
    }
    sess.written = fin;
  }
  // When a run ends, whatever was still "live" stays in the box as heard.
  function keepTail(){ sess.tail = ''; }

  function finish(message){
    if(sess.ended) return;
    sess.ended = true;
    clearInterval(sess.watchdog); clearTimeout(sess.stopTimer);
    keepTail();
    if(sess.rec){ sess.rec.onresult = sess.rec.onerror = sess.rec.onend = null; }
    if(_micRec === sess) resetMicUI();
    if(message){ showToast(message.split(/[.—]/)[0].trim()); voiceNote(message); }
  }
  function stop(message){
    if(sess.stopping) return;
    sess.stopping = true;
    sess.stopMessage = message || '';
    try{ sess.rec && sess.rec.stop(); }catch(e){}
    // Safety net: some browsers (older iOS) never fire onend.
    sess.stopTimer = setTimeout(function(){ finish(sess.stopMessage); }, VOICE_STOP_GRACE_MS);
  }
  sess.stop = stop;
  sess.abortForSort = function(){
    sess.stopping = true; keepTail();
    try{ sess.rec && sess.rec.abort(); }catch(e){}
    finish('');
  };

  function startRun(){
    var rec = new SpeechRec();
    sess.rec = rec; sess.written = ''; sess.runStartedAt = Date.now(); sess.runHeard = false;
    rec.lang = navigator.language || 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    var activity = function(){ sess.lastActivity = Date.now(); sess.runHeard = true; sess.heardAnything = true; };
    rec.onaudiostart = function(){ sess.runHeard = true; sess.heardAnything = true; };
    rec.onspeechstart = activity;
    rec.onresult = function(e){
      if(sess.rec !== rec) return;
      activity();
      var t = transcriptFromResults(e.results);
      commitFinal(t.final);
      showInterim(t.interim);
    };
    rec.onerror = function(e){
      if(sess.rec !== rec) return;
      var code = e && e.error;
      if(code === 'no-speech') return;                 // just a quiet moment — keep listening
      if(code === 'aborted' && sess.stopping) return;  // we asked for it
      sess.fatal = code || 'unknown';
      // Normally onend follows; if this browser doesn't send it, end anyway.
      clearTimeout(sess.stopTimer);
      sess.stopTimer = setTimeout(function(){ if(sess.rec === rec) finish(basicVoiceErrorMessage(sess.fatal)); }, VOICE_STOP_GRACE_MS);
    };
    rec.onend = function(){
      if(sess.rec !== rec || sess.ended) return;
      keepTail();
      if(sess.stopping){ finish(sess.stopMessage); return; }
      if(sess.fatal){ finish(basicVoiceErrorMessage(sess.fatal)); return; }
      if(Date.now() - sess.lastActivity > VOICE_IDLE_MS){
        finish("Stopped listening after a quiet stretch. Everything it heard is in the box — tap the mic to carry on.");
        return;
      }
      // Ended on its own without ever hearing anything, again and again: this
      // browser can't really listen (typical of the installed iPhone app).
      if(!sess.runHeard && Date.now() - sess.runStartedAt < 1500){
        if(++sess.quickEnds >= 3){
          finish(isIOS() ? IOS_APP_VOICE_MSG : "Voice keeps stopping straight away on this device. Your keyboard's 🎤 dictation key may work better.");
          return;
        }
      } else sess.quickEnds = 0;
      startRun(); // the browser ended the run on its own — keep listening
    };
    try{ rec.start(); }
    catch(err){
      finish(isInstalledIOSApp() ? IOS_APP_VOICE_MSG : "Couldn't start the microphone — tap the mic to try again.");
    }
  }

  // Idle safety net that also covers browsers that never fire onend:
  // only a long stretch with no speech and no results stops listening.
  sess.watchdog = setInterval(function(){
    if(sess.ended){ clearInterval(sess.watchdog); return; }
    if(!sess.stopping && Date.now() - sess.lastActivity > VOICE_IDLE_MS){
      stop("Stopped listening after a quiet stretch. Everything it heard is in the box — tap the mic to carry on.");
    }
  }, 5000);

  startRun();
}

document.getElementById('dump-mic').addEventListener('click', function(){
  // A kept HQ recording waiting for a retry comes first — never strand it.
  if(_whisperPending && !window._whisperTranscribing && !window._whisperRecording){
    if(window.PaceWhisper){ whisperTranscribe(_whisperPending.blob); return; }
  }

  // ---- WHISPER PATH ----
  if(window.PaceWhisper && (window.PaceWhisper.enabled() || window._whisperRecording || window._whisperTranscribing)){
    // Tap while transcribing: stop — the recording is kept for later
    if(window._whisperTranscribing){
      window.PaceWhisper.cancel();
      return;
    }
    // Second tap: stop recording
    if(window._whisperRecording){
      if(window._whisperMR){ try{ window._whisperMR.stop(); } catch(e){ resetMicUI(); } }
      else { cancelWhisperAttempt(); } // permission prompt still open — back out; a late answer starts nothing
      return;
    }
    whisperStartRecording();
    return;
  }

  // ---- BASIC VOICE PATH ----
  if(_micListening && _micRec){
    _micRec.stop('');
    return;
  }
  var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if(!SpeechRec){
    var msg = isIOS() ? IOS_APP_VOICE_MSG : "This browser doesn't offer basic voice. Turn on High-quality voice in Settings, or use your keyboard's 🎤 dictation key.";
    showToast("Basic voice isn't available here");
    voiceNote(msg);
    return;
  }
  startBasicVoice(SpeechRec);
});

// Tapping "Sort" while listening: keep everything heard so far, then stop
// cleanly so late results don't land in the box after it has been cleared.
(function(){
  var sortBtn = document.getElementById('dump-sort-btn');
  if(sortBtn) sortBtn.addEventListener('click', function(){
    if(_micListening && _micRec && _micRec.abortForSort) _micRec.abortForSort();
  });
})();

/* Leaving the dump screen (any route) or the page going into the background stops
   both voice paths. Basic voice keeps everything it heard in the box. HQ voice stops
   the recorder and releases the microphone; the audio so far is KEPT as a pending
   recording (not transcribed in the background), so the mic offers "tap to try
   again" when they come back — nothing they said is thrown away. */
function stopVoiceForLeave(){
  if(_micListening && _micRec && _micRec.abortForSort) _micRec.abortForSort();
  if(window._whisperRecording){
    var mr = window._whisperMR;
    if(mr){ mr.__paceAway = true; try{ mr.stop(); } catch(e){ if(window._whisperStream) stopStream(window._whisperStream); resetMicUI(); } }
    else cancelWhisperAttempt();
  }
}
(function(){
  var dumpScreen = document.querySelector('[data-screen="dump"]');
  if(dumpScreen && typeof MutationObserver !== 'undefined'){
    new MutationObserver(function(){
      if(!dumpScreen.classList.contains('active')) stopVoiceForLeave();
    }).observe(dumpScreen, {attributes:true, attributeFilter:['class']});
  }
  document.addEventListener('visibilitychange', function(){ if(document.visibilityState === 'hidden') stopVoiceForLeave(); });
  window.addEventListener('pagehide', stopVoiceForLeave);
})();

// Test seam (no behaviour): the transcript builder is pure.
window.__paceVoice = { transcriptFromResults: transcriptFromResults };

/* ===== SORT SHEET ===== */
var _sortItems = [];
var prioMap = {urgent:1, high:2, med:3, now:1, soon:3, later:4};

/* The open task a sort-sheet item will merge into, or null (kept separate, or no match,
   or that task is no longer open). */
function mergeTarget(item){
  if(!item || !item._merge || item._keepSeparate) return null;
  var t = store.get().tasks.find(function(x){ return x.id === item._merge.id; });
  return isOpen(t) ? t : null;
}
function matchedTask(item){
  if(!item || !item._merge) return null;
  var t = store.get().tasks.find(function(x){ return x.id === item._merge.id; });
  return isOpen(t) ? t : null;
}
/* One gentle line: it is already on the list, and saying it again gives it more weight. */
function mergeNoteHtml(t){
  var paused = t.status === 'today' && t.notTodayUntil && t.notTodayUntil > localDateStr();
  var name = '“<span class="ss-merge-name">'+escHtml(t.name)+'</span>”';
  if(t.status === 'someday') return 'Waiting in Someday: '+name+' — this brings it back to today, with more weight';
  if(paused) return 'Already on your list, set aside for today: '+name+' — this brings it back, with more weight';
  return 'Already on your list: '+name+' — this gives it more weight';
}

/* After a merge toggle rebuilds the list: focus the toggle in the same row (keyboard
   and screen-reader users stay where they were) and say what changed, politely. */
function rebuildAndRefocus(items, rowIdx, message){
  buildSortList(items);
  var row = document.querySelectorAll('#ss-list-1 .ss-row')[rowIdx];
  var t = row && row.querySelector('.ss-merge-toggle');
  if(t) t.focus();
  var live = document.getElementById('ss-live');
  if(live){ live.textContent = ''; setTimeout(function(){ live.textContent = message; }, 30); }
}

function buildSortList(items){
  var el = document.getElementById('ss-list-1');
  el.innerHTML = '';
  var isAI = window._sortMethod === 'ai';
  items.forEach(function(item, i){
    var catLabel = (CAT[item.category]||CAT.admin).label;
    var row = document.createElement('div'); row.className='ss-row';
    var top = document.createElement('div'); top.className='ss-row-top';
    var target = mergeTarget(item), matched = matchedTask(item);
    if(target){
      // A repeat of an open task: merged by default, no category needed.
      row.classList.add('ss-row-merge');
      top.innerHTML = '<span class="ss-sw '+catCls(target.category)+'"></span><span class="ss-name">'+escHtml(item.name)+'</span><span class="ss-meta">'+(CAT[target.category]||CAT.admin).label+'</span>';
      row.appendChild(top);
      var note = document.createElement('div'); note.className='ss-merge-note';
      note.innerHTML = mergeNoteHtml(target);
      row.appendChild(note);
      var keep = document.createElement('button'); keep.type='button'; keep.className='ss-merge-toggle ss-keep-separate';
      keep.textContent = 'keep as a separate task';
      keep.addEventListener('click', function(){
        item._keepSeparate = true;
        rebuildAndRefocus(items, i, '“'+item.name+'” will be added as a separate task.');
      });
      row.appendChild(keep);
      el.appendChild(row);
      return;
    }
    if(item._needsCategory){
      // Low-confidence category: explicit "you decide" state instead of a silent guess
      top.innerHTML = '<span class="ss-sw ss-sw-unset"></span><span class="ss-name">'+escHtml(item.name)+'</span><button type="button" class="ss-cat-choose" aria-expanded="false" aria-label="Choose a category for this task">you decide</button>';
      row.appendChild(top);
      var pick = document.createElement('div'); pick.className='ss-catpick hidden';
      var cats = (store.get().categories || ['health','selfcare','creative','work','admin','home','social']).filter(function(c){ return CAT[c]; });
      cats.forEach(function(c){
        var b = document.createElement('button'); b.type='button'; b.className='ss-catpick-btn';
        b.innerHTML = '<span class="ss-sw '+catCls(c)+'"></span>'+CAT[c].label;
        b.addEventListener('click', function(){
          item.category = c;
          item._needsCategory = false;
          buildSortList(items);
        });
        pick.appendChild(b);
      });
      row.appendChild(pick);
      var chooseBtn = top.querySelector('.ss-cat-choose');
      chooseBtn.addEventListener('click', function(){
        var open = pick.classList.toggle('hidden');
        chooseBtn.setAttribute('aria-expanded', open ? 'false' : 'true');
      });
    } else {
      top.innerHTML = '<span class="ss-sw '+catCls(item.category)+'"></span><span class="ss-name">'+escHtml(item.name)+'</span><span class="ss-meta">'+catLabel+'</span>';
      row.appendChild(top);
    }
    if(isAI){
      if(item._whyFromAI && item.why){
        // AI inferred the motivation — show it so the user can see why it's here
        var whyEl = document.createElement('div'); whyEl.className='ss-why-text';
        whyEl.textContent = item.why;
        row.appendChild(whyEl);
      } else {
        // Optional, never blocking — skip by simply not typing
        var inp = document.createElement('input'); inp.type='text'; inp.className='ss-why-input';
        inp.placeholder = 'why does this matter to you? (optional)';
        inp.maxLength = 140;
        inp.setAttribute('aria-label','Why does this matter to you? Optional.');
        inp.value = item.why || '';
        inp.addEventListener('input', function(){ item.why = inp.value; });
        row.appendChild(inp);
      }
    }
    if(matched && item._keepSeparate){
      var back = document.createElement('button'); back.type='button'; back.className='ss-merge-toggle ss-merge-again';
      back.innerHTML = item._merge.suggested && !item._mergeChosen
        ? 'Is this the same as “'+escHtml(matched.name)+'”? — merge it' // the AI's guess with no word in common: not selected
        : 'it’s the same as “'+escHtml(matched.name)+'” — merge it';
      back.addEventListener('click', function(){
        item._keepSeparate = false; item._mergeChosen = true;
        rebuildAndRefocus(items, i, '“'+item.name+'” will merge with “'+matched.name+'”, giving it more weight.');
      });
      row.appendChild(back);
    }
    el.appendChild(row);
  });
  var sub = document.getElementById('ss-sub-1');
  if(sub){
    var methodNote = window._sortMethod === 'ai' ? ' · sorted with AI' : ' · simple sort';
    var nMerge = items.filter(function(it){ return mergeTarget(it); }).length;
    sub.textContent = items.length+' thing'+(items.length!==1?'s':'')+' · grouped by where they seem to fit'
      + (nMerge ? ' · '+nMerge+' already on your list' : '') + methodNote;
  }
}

function buildEditList(items){
  var el = document.getElementById('ss-edit-list');
  el.innerHTML = '';
  items.forEach(function(item, i){
    var row = document.createElement('div'); row.className='ss-erow';
    var weights = ['urgent','high','med','low','min'];
    var curLabel = item.priority===1?'urgent':item.priority===2?'high':item.priority===3?'med':item.priority===4?'low':'min';
    var wHtml = weights.map(function(w){ return '<button class="w'+(w===curLabel?' on':'')+'" type="button" data-w="'+w+'">'+w+'</button>'; }).join('');
    row.innerHTML = '<div class="ss-erow-top"><span class="ss-sw '+catCls(item.category)+'"></span><span class="ss-name">'+escHtml(item.name)+'</span></div><div class="ss-weights">'+wHtml+'</div>';
    var wRow = row.querySelector('.ss-weights');
    wRow.addEventListener('click', function(e){
      var btn = e.target.closest('.w'); if(!btn) return;
      wRow.querySelectorAll('.w').forEach(function(b){ b.classList.remove('on'); }); btn.classList.add('on');
      var wVal = btn.dataset.w;
      items[i].priority = wVal==='urgent'?1:wVal==='high'?2:wVal==='med'?3:wVal==='low'?4:5;
      delete items[i]._statedPriority; // the person's own choice is what a merge uses now
    });
    el.appendChild(row);
  });
}

function showSortSheet(items, method){
  window._sortMethod = method || 'simple';
  if(window._sortMethod !== 'ai') window._sortAliases = null; // same_as only counts for the request that made it
  // Owner's rule 4: the same task said twice in one dump is one task, said loudly,
  // and an item that repeats an open task merges into it (the default; the row
  // offers "keep as a separate task"). No modals on this path.
  _sortItems = prepareDumpItems(items, store.get().tasks, window._sortAliases);
  window._sortItems = _sortItems;
  buildSortList(_sortItems);
  document.getElementById('ss-step-1').classList.remove('hidden');
  document.getElementById('ss-step-2').classList.add('hidden');
  document.getElementById('ss-step-3').classList.add('hidden');
  document.getElementById('sort-scrim').classList.add('open');
  document.getElementById('sort-sheet').classList.add('open');
}

var VALID_CATS = {health:1,selfcare:1,creative:1,work:1,admin:1,home:1,social:1};
var VALID_ENERGY = {body:1,mind:1,both:1};
var VALID_CAP = {low:1,med:1,high:1};

/* Model reply items → sort-sheet items. Any weight the model left out or got
   wrong falls back to inferWeights() on the title, field by field. */
function mapAIItems(arr){
  var out = [];
  (arr||[]).forEach(function(it){
    try {
      if(!it || typeof it !== 'object' || Array.isArray(it)) return; // malformed item: drop it, keep the batch
      var displayName = String(it.title||it.name||'').trim().slice(0,200);
      var originalText = String(it.source_text||it.name||it.title||'').trim().slice(0,300);
      if(!displayName) displayName = originalText.slice(0,200);
      if(!displayName) return;
      var inferred = inferWeights(displayName) || {};
      var prio = Math.round(Number(it.priority));
      if(!(prio>=1 && prio<=5)) prio = (inferred.priority>=1 && inferred.priority<=5) ? inferred.priority : 3;
      var conf = Number(it.confidence);
      if(!(conf>=0 && conf<=1)) conf = 1; // missing/invalid confidence → treat as confident (old behavior)
      var whyVal = (typeof it.why==='string') ? it.why.trim().slice(0,140) : '';
      out.push({
        same_as: (typeof it.same_as==='string' && /^t\d{1,3}$/.test(it.same_as)) ? it.same_as : null, // checked against this request's aliases later
        name: displayName,
        _originalText: originalText,
        category: VALID_CATS[it.category] ? it.category : guessCategory(displayName),
        priority: prio,
        energy: VALID_ENERGY[it.energy] ? it.energy : (VALID_ENERGY[inferred.energy] ? inferred.energy : 'both'),
        capacity: VALID_CAP[it.capacity] ? it.capacity : (VALID_CAP[inferred.capacity] ? inferred.capacity : 'med'),
        why: whyVal,
        _whyFromAI: !!whyVal,
        _needsCategory: !VALID_CATS[it.category] || conf < 0.6
      });
    } catch(itemErr){ /* one bad item never sinks the batch */ }
  });
  return out;
}

// Honest, gentle wording per failure kind (see PaceAI in adapter-ai.js).
var SORT_FAIL_MSG = {
  network:  "Couldn't reach the AI — used simple sorting this time",
  auth:     "That AI key doesn't seem right — check Settings. Used simple sorting for now",
  permission: "The AI didn't allow that request — check the key in Settings. Used simple sorting for now",
  billing:  'The AI account behind this key is out of credit — used simple sorting for now',
  toolong:  'That was more than the AI can take in one go — used simple sorting. Smaller pieces work better with AI',
  rejected: 'The AI service turned that request down — used simple sorting this time',
  busy:     'The AI is busy right now — used simple sorting this time',
  refusal:  "The AI couldn't sort this one — used simple sorting instead",
  unusable: "The AI's reply came back garbled — used simple sorting this time",
  timeout:  'The AI took too long — used simple sorting this time',
  nokey:    'Used simple sorting'
};

// Today's focus only: yesterday's check-in is not "today's focus" (same rule as the ranking).
function currentFocusCategory(){
  var ci = checkinForDay(store.get(), localDateStr());
  return ci ? (ci.focusCategory || null) : null;
}

// Simple (no-AI) sort. A dump with nothing parseable keeps its text and says so —
// never an empty "0 things" sheet.
function showSimpleSort(text, toastMsg){
  var items = parseDump(text);
  if(!items.length){
    showToast(toastMsg
      ? "The AI couldn't sort that just now, and I couldn't find a task in it myself — your words are still here"
      : "I couldn't find a task in that — your words are still here. Try adding what you'd like to do?");
    return false;
  }
  if(toastMsg) showToast(toastMsg);
  showSortSheet(items, 'simple');
  return true;
}

var _sortAbort = null; // live while an AI sort is in flight; a second tap aborts it

function openSortSheet(){
  if(_sortAbort){ _sortAbort.abort(); return; } // "tap to skip" → catch() → simple sort
  var text = document.getElementById('dump-textarea').value.trim();
  if(!text){ showToast('Add something to sort first'); return; }
  if(!window.PaceAI || !window.PaceAI.available()){
    showSimpleSort(text);
    return;
  }
  // The person's open tasks, under short aliases, so the AI can say which one an item repeats.
  var aliases = aliasOpenTasks(store.get().tasks);
  var btn = document.getElementById('dump-sort-btn');
  _sortAbort = window.AbortController ? new AbortController() : null;
  if(_sortAbort){
    btn.innerHTML = 'sorting gently… <span style="opacity:.65;font-size:13px">tap to skip</span>';
  } else {
    btn.textContent = 'sorting gently…';
    btn.disabled = true; // no way to cancel on this browser; the AI timeout still bounds the wait
  }
  // 4096 max_tokens: per-task objects echo source_text and carry why/confidence,
  // so worst-case output is ~3× the dump length; 4096 covers a ~1000-token dump.
  // A reply cut off at the limit is salvaged below rather than discarded.
  window.PaceAI.request([{
    role:'user',
    content: buildDumpPrompt(text, currentFocusCategory(), aliases.list)
  }], 4096, {schema: dumpSchema(), signal: _sortAbort ? _sortAbort.signal : undefined})
  .then(function(reply){
    var got = extractJsonItems(reply.text, ['tasks']);
    if(!got.found){
      // A well-formed empty list means "nothing to do in there" — that's an answer, not a failure.
      if(/\[\s*\]/.test(reply.text) && !reply.truncated){
        showToast("I didn't find anything to do in that — your words are still here if you want to add more");
        return;
      }
      showSimpleSort(text, SORT_FAIL_MSG.unusable);
      return;
    }
    var out = mapAIItems(got.items);
    if(!out.length){
      if(got.items.length){ showSimpleSort(text, SORT_FAIL_MSG.unusable); return; }
      showToast("I didn't find anything to do in that — your words are still here if you want to add more");
      return;
    }
    window._sortAliases = aliases.byAlias;
    showSortSheet(out, 'ai');
    if(got.truncated || reply.truncated) showToast('That was a long one — I may have missed the very end, so check the list');
  })
  .catch(function(e){
    var kind = e && e.kind;
    if(kind === 'cancelled'){ showSimpleSort(text); return; } // the person chose to skip: no error toast
    var proxied = !!(window._paceProxyActive && window._paceProxyActive());
    var msg = kind === 'quota' ? e.message
      : (kind === 'permission' && proxied) ? "This copy of Pace isn't allowed to use the shared AI — used simple sorting this time"
      : (SORT_FAIL_MSG[kind] || SORT_FAIL_MSG.unusable);
    showSimpleSort(text, msg);
  })
  .finally(function(){
    _sortAbort = null;
    btn.innerHTML = 'Sort into canvas <span style="font-size:17px">→</span>';
    btn.disabled = false;
  });
}

function closeSortSheet(){
  document.getElementById('sort-scrim').classList.remove('open');
  document.getElementById('sort-sheet').classList.remove('open');
}

document.getElementById('dump-sort-btn').addEventListener('click', openSortSheet);
document.getElementById('sort-scrim').addEventListener('click', closeSortSheet);
document.getElementById('ss-cancel-btn').addEventListener('click', closeSortSheet);

document.getElementById('ss-edit-btn').addEventListener('click', function(){
  buildEditList(_sortItems);
  document.getElementById('ss-step-1').classList.add('hidden');
  document.getElementById('ss-step-2').classList.remove('hidden');
});
document.getElementById('ss-back-btn').addEventListener('click', function(){
  document.getElementById('ss-step-2').classList.add('hidden');
  document.getElementById('ss-step-1').classList.remove('hidden');
});

/* Confirm lives in ONE place: the merge-aware handler on ss-confirm-btn /
   ss-save-btn in ui-weekly-merge.js. These two helpers are what it uses. */

// A "you decide" task is never saved with a silent guess: if any is still
// unchosen, show step 1, open the first picker and ask gently. Returns false.
function sortReadyToConfirm(){
  // Merged rows go into a task that already has a category: only rows being added need one.
  var pending = _sortItems.filter(function(it){ return it._needsCategory && !mergeTarget(it); });
  if(!pending.length) return true;
  buildSortList(_sortItems); // a merge target may have been finished since: its row now needs a home
  document.getElementById('ss-step-2').classList.add('hidden');
  document.getElementById('ss-step-1').classList.remove('hidden');
  var firstPick = document.querySelector('#ss-list-1 .ss-catpick');
  var firstBtn = document.querySelector('#ss-list-1 .ss-cat-choose');
  if(firstPick && firstPick.classList.contains('hidden')){
    firstPick.classList.remove('hidden');
    if(firstBtn) firstBtn.setAttribute('aria-expanded','true');
  }
  if(firstBtn) firstBtn.focus();
  showToast(pending.length === 1
    ? 'One task needs a home first — tap “you decide” to pick where it fits'
    : pending.length + ' tasks need a home first — tap “you decide” to pick where they fit');
  return false;
}

// Sort-sheet item → full task object (shared task shape).
function sortItemToTask(item){
  var whyVal = (item.why && String(item.why).trim()) ? String(item.why).trim().slice(0,140) : '';
  return {id:Math.random().toString(36).slice(2,10), name:item.name, category:VALID_CATS[item.category] ? item.category : 'admin',
    priority:(item.priority>=1 && item.priority<=5) ? item.priority : 3,
    energy:VALID_ENERGY[item.energy] ? item.energy : 'both',
    capacity:VALID_CAP[item.capacity] ? item.capacity : 'med',
    types:[], why:whyVal, notes:wordingNotes(item.name, item._names, []), // a second wording said in this dump is kept
    emotion:null, status:'today', createdAt:new Date().toISOString(), completedAt:null};
}
window._paceSortSheet = { readyToConfirm: sortReadyToConfirm, toTask: sortItemToTask, mergeTarget: mergeTarget };

document.getElementById('ss-go-today').addEventListener('click', function(){
  closeSortSheet();
  renderToday();
  showScreen('today');
});

/* ===== INIT ===== */
import { localDateStr } from './core-dates.js'; // a Pace "day" is the user's LOCAL day
var _persistToastShown = false;
storageAdapter.onPersistError(function(){
  if(_persistToastShown) return;
  _persistToastShown = true;
  var showIt = function(){ showToast("Couldn't save just now — your changes are held in memory. Consider exporting a backup."); };
  // The toast element lives later in the document; if a failure fires this
  // early in the parse, wait for the DOM instead of losing the message.
  if(document.getElementById('global-toast')) showIt();
  else document.addEventListener('DOMContentLoaded', showIt);
});

/* Ask the browser for persistent storage once, after the first real user
   interaction (browsers ignore the request on page load). No UI about it. */
function requestPersistentStorage(){
  document.removeEventListener('pointerdown', requestPersistentStorage);
  document.removeEventListener('keydown', requestPersistentStorage);
  if(!(navigator.storage && navigator.storage.persist)) return;
  navigator.storage.persist().then(function(granted){
    var s = store.get();
    if(s && s.prefs && s.prefs.persistentStorage !== granted){
      s.prefs.persistentStorage = granted;
      store.save();
    }
  }, function(){ /* request denied/unavailable — not a data-save failure */ });
}

var _booted = false;

/* 3.1 Day rollover — runs ONCE per local calendar day, guarded by lastActiveDate.
   Pure rolloverTasks() re-parks untouched status:'today' tasks without shame flags
   and ends "not today" pauses whose day has come. Returns true on a new day. */
function rollDay(state, today){
  var isNewDay = state.lastActiveDate !== today;
  if(state.onboarded && state.lastActiveDate && isNewDay){
    state.tasks = rolloverTasks(state, today);
  }
  // Always update lastActiveDate so subsequent same-day boots skip rollover.
  state.lastActiveDate = today;
  store.save();
  store.logEvent('day_opened', {}); // item 4
  return isNewDay;
}

function bootApp(){
  store.load(); // authoritative load — picks up anything init() restored from IndexedDB
  var state = store.get();
  var today = localDateStr();
  rollDay(state, today);

  renderToday();
  applyCheckinGreeting();

  // 3.2 Check-in gating: new day → check-in; same-day reopen → skip to today.
  if(!state.onboarded){
    showScreen('onboarding-welcome');
  } else if(state.lastCheckinDate !== today){
    applyCheckinGreeting();
    showScreen('checkin');
  } else {
    showScreen('today');
  }
  document.addEventListener('pointerdown', requestPersistentStorage);
  document.addEventListener('keydown', requestPersistentStorage);
}
function bootOnce(){ if(_booted) return; _booted = true; bootApp(); }

/* ===== NEW DAY ON RESUME =====
   An installed app is usually resumed from the background, not cold-booted, so
   bootApp's day check alone would leave yesterday's screen up all morning.
   Re-check when the page becomes visible, is restored from the back/forward
   cache, regains focus, and once a minute while visible (covers an app left
   open past midnight). Never interrupts: if the person is mid-task (text in the
   dump box, a drawer or sheet open, a field being typed in), the change waits
   and is retried until it is safe. */
function _isOpen(id){ var el = document.getElementById(id); return !!(el && el.classList.contains('open')); }
function _isShown(id){ var el = document.getElementById(id); return !!(el && el.style.display && el.style.display !== 'none'); }
function safeToInterrupt(){
  var active = document.querySelector('[data-screen].active');
  var screen = active ? active.dataset.screen : '';
  if(/^onboarding/.test(screen)) return false;
  var ta = document.getElementById('dump-textarea');
  if(screen === 'dump' && ta && ta.value.trim()) return false;           // unsaved dump text
  if(_openTaskId || _isOpen('drawer') || _isOpen('sort-sheet') || _isOpen('breakdown')) return false;
  if(_isShown('merge-modal')) return false;
  var fe = document.activeElement;
  var typing = fe && (fe.tagName === 'TEXTAREA' || (fe.tagName === 'INPUT' && /^(text|search|)$/i.test(fe.type||'')));
  if(typing && fe.value && fe.value.trim() && fe.getClientRects().length) return false; // a visible field mid-typing
  return true;
}
var _dayCheckPending = false;
function checkNewDay(){
  if(!_booted) return;
  if(typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  var state = store.get();
  if(!state || !state.onboarded) return;
  var today = localDateStr();
  if(state.lastActiveDate === today){ _dayCheckPending = false; return; }
  if(!safeToInterrupt()){ _dayCheckPending = true; return; }   // try again on the next check
  _dayCheckPending = false;
  rollDay(state, today);
  renderToday();
  applyCheckinGreeting();
  // same gate as a cold boot: a new day asks for a check-in unless one exists
  if(state.lastCheckinDate !== today) showScreen('checkin');
}
document.addEventListener('visibilitychange', function(){ if(document.visibilityState === 'visible') checkNewDay(); });
window.addEventListener('pageshow', function(){ checkNewDay(); });
window.addEventListener('focus', function(){ checkNewDay(); });
setInterval(checkNewDay, 60000);

storageAdapter.init().then(function(){
  if(!_booted){ bootOnce(); return; }
  // The safety timeout below booted first (IDB was slow); nothing was saved
  // meanwhile. If init restored the durable copy into localStorage, load it —
  // the default the early boot showed is dropped. Otherwise save what is in
  // memory now (it was loaded from localStorage, plus any changes since).
  if(storageAdapter.restored) bootApp();
  else if(storageAdapter.hadHeldWrites()) store.save();
}, bootOnce);
/* Safety net: if IndexedDB hangs, boot on localStorage alone. The app must
   never fail to boot because of the durability layer. */
setTimeout(bootOnce, 2500);

window.openDrawer = openDrawer;
window.closeDrawer = closeDrawer;   // SEAM (added in split): consumed by ui-shell.js showScreen
window.checkStaleTop = checkStaleTop; // SEAM (added in split): consumed by ui-today.js renderToday
window.timeOfDay = timeOfDay;
window._getOpenTaskId = function(){ return _openTaskId; };
window.Pace = { checkNewDay: checkNewDay, store: store, showScreen: showScreen, renderToday: renderToday, openDrawer: openDrawer, showToast: showToast, timeOfDay: timeOfDay, applyCheckinGreeting: applyCheckinGreeting, _loadSampleData: loadSampleData, escHtml: escHtml, sanitizeState: sanitizeState };
