/* ===== PACE AI HELPER ===== */
import { classifyAIError } from './core-logic.js';
(function(){
'use strict';

/* ===== AI PROXY CONFIG (roadmap item 5 — kill BYOK) =====
   While PROXY_URL is empty (the default), Pace behaves EXACTLY as before: it uses
   the key you paste in Settings (BYOK) and talks straight to api.anthropic.com.
   To switch the whole app to the managed proxy (no key needed by anyone), set
   PROXY_URL below to your deployed Cloudflare Worker URL — e.g.
   'https://pace-ai-proxy.<your-subdomain>.workers.dev'. For device-local testing you
   can instead run  localStorage.setItem('pace.proxyurl', '<url>')  in the console;
   that override wins and lets you flip proxy mode on without redeploying the app.
   When proxy mode is active the pasted key is ignored and never sent.
   NOTE: the Worker is text-only — photo/vision transcription still needs a BYOK key. */
var PROXY_URL = '';
function proxyUrl(){
  try { return (localStorage.getItem('pace.proxyurl') || PROXY_URL || '').trim(); }
  catch(e){ return PROXY_URL; }
}
function deviceId(){
  var id = '';
  try { id = localStorage.getItem('pace.device') || ''; } catch(e){}
  if(!/^[A-Za-z0-9-]{8,64}$/.test(id)){
    id = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : ('dev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12));
    try { localStorage.setItem('pace.device', id); } catch(e){}
  }
  return id;
}
window._paceProxyActive = function(){ return !!proxyUrl(); };

/* Failure kinds the UI can tell apart (err.kind):
     'nokey'    no AI configured
     'network'  fetch itself failed (offline, blocked)
     'auth'     the pasted key was rejected (401/403)
     'quota'    the managed proxy's daily allowance is used up
     'permission' the key (or this copy of the app, via the proxy) isn't allowed (403)
     'billing'  the AI account behind the key is out of credit
     'toolong'  the request was more than the AI takes in one go
     'rejected' the API turned the request down for another reason (a 400 we don't expect)
     'busy'     rate limited / overloaded / server error, still failing after one retry
     'refusal'  the model declined (stop_reason "refusal")
     'unusable' a reply arrived but had no text we can use
     'timeout'  no complete reply within AI_TIMEOUT_MS (a stalled connection)
     'cancelled' the caller aborted opts.signal (e.g. "tap to skip")
   err.message is a gentle, stand-alone sentence (the photo flow shows it as-is). */
var AI_MSG = {
  nokey:    'AI is off — add a key in Settings',
  network:  "Couldn't reach the AI — check your connection",
  auth:     "That key doesn't seem right — check Settings",
  permission: "That key isn't allowed to do this — check its permissions, or try another key in Settings",
  billing:  "The AI account behind this key is out of credit — simple sorting still works",
  toolong:  "That's more than the AI can take in one go — try it in smaller pieces",
  rejected: "The AI service turned that request down — simple sorting still works",
  quota:    "You've used today's AI sorting — it resets tomorrow. Simple sorting still works.",
  busy:     'The AI is busy right now — try again in a little while',
  refusal:  "The AI couldn't help with that one",
  unusable: "The AI's reply came back garbled",
  timeout:  'That took too long — try again on wifi',
  cancelled: 'Cancelled'
};
function aiError(kind, msg){
  var e = new Error(msg || AI_MSG[kind] || AI_MSG.unusable);
  e.kind = kind;
  return e;
}
function retryable(status){ return status === 429 || status === 529 || status >= 500; }
/* Read an error reply's body (it may be empty or not JSON) and map it to a kind. */
async function errorFromResponse(resp, proxied){
  var body = null;
  try { body = await resp.json(); } catch(e){}
  var c = classifyAIError(resp.status, body);
  var e = aiError(c.kind === 'schema' ? 'rejected' : c.kind,
    (proxied && c.kind === 'permission') ? "This copy of Pace isn't allowed to use the shared AI — simple sorting still works" : undefined);
  e._retry = c.retry;
  e._schema = c.kind === 'schema';
  return e;
}
/* Hard ceiling on a whole request (retry included). A stalled phone connection can
   leave fetch pending for minutes; past this the caller's normal fallback runs.
   45s covers a worst-case 4096-token dump. Tests may shorten it. */
function aiTimeoutMs(){ return (typeof window.__paceAITimeoutMs === 'number') ? window.__paceAITimeoutMs : 45000; }
function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
// Short pause before the single retry; tests may shorten it.
function retryDelay(){ return (typeof window.__paceAIRetryMs === 'number') ? window.__paceAIRetryMs : 1200; }

/* Read a Messages API reply: first non-empty text block (a thinking block may come
   first), plus stop_reason. 'refusal' throws; 'max_tokens' is returned so callers
   can salvage the complete part and say so. */
function readReply(data){
  if(data && data.stop_reason === 'refusal') throw aiError('refusal');
  var blocks = (data && Array.isArray(data.content)) ? data.content : [];
  var text = '';
  for(var i=0;i<blocks.length;i++){
    var b = blocks[i];
    if(b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()){ text = b.text; break; }
  }
  if(!text) throw aiError('unusable');
  return {text: text, stopReason: (data && data.stop_reason) || null, truncated: !!(data && data.stop_reason === 'max_tokens')};
}

window.PaceAI = {
  getKey: function(){ return localStorage.getItem('pace.apikey') || ''; },
  _remainingToday: null,
  AI_MSG: AI_MSG,

  // True when AI (text) is reachable: managed proxy active OR a BYOK key is set.
  // Use this — not a bare apikey check — to gate AI features. (Photo/vision is the
  // one exception: the proxy is text-only, so it still requires a BYOK key.)
  available: function(){ return !!(proxyUrl() || this.getKey()); },

  /* Back-compatible: resolves to the reply text (photo flow). */
  claudeCall: async function(messages, maxTokens, opts){
    var r = await this.request(messages, maxTokens, opts);
    return r.text;
  },

  /* Full reply: {text, stopReason, truncated}. opts.schema (a JSON schema) asks
     the API to guarantee that JSON shape via structured outputs. opts.signal (an
     AbortSignal) lets the caller cancel. Throws an Error with .kind (see AI_MSG).
     Retries once on 429/529/5xx; gives up with 'timeout' after aiTimeoutMs(). */
  request: function(messages, maxTokens, opts){
    opts = Object.assign({}, opts);
    var userSignal = opts.signal;
    var ctrl = window.AbortController ? new AbortController() : null;
    opts._netSignal = ctrl ? ctrl.signal : undefined;
    var timer;
    var guard = new Promise(function(_, reject){
      timer = setTimeout(function(){ if(ctrl) ctrl.abort(); reject(aiError('timeout')); }, aiTimeoutMs());
      if(userSignal){
        var onCancel = function(){ if(ctrl) ctrl.abort(); reject(aiError('cancelled')); };
        if(userSignal.aborted) onCancel();
        else userSignal.addEventListener('abort', onCancel, {once:true});
      }
    });
    return Promise.race([this._request(messages, maxTokens, opts), guard])
      .finally(function(){ clearTimeout(timer); });
  },

  _request: async function(messages, maxTokens, opts){
    var self = this;
    var call = proxyUrl() ? '_proxyCall' : '_byokCall';
    if(call === '_byokCall' && !this.getKey()) throw aiError('nokey');
    try {
      return await self[call](messages, maxTokens, opts);
    } catch(e){
      if(e && e.kind === 'busy' && e._retry){
        await wait(retryDelay());
        return await self[call](messages, maxTokens, opts);
      }
      throw e;
    }
  },

  // Managed proxy path: no key in the browser; server holds it, rate-limits per device.
  _proxyCall: async function(messages, maxTokens, opts){
    var resp;
    var body = { messages: messages, max_tokens: maxTokens || 1024 };
    if(opts && opts.schema) body.output_config = {format:{type:'json_schema', schema: opts.schema}};
    try {
      resp = await fetch(proxyUrl(), {
        method: 'POST',
        signal: opts && opts._netSignal,
        headers: {
          'content-type': 'application/json',
          'x-pace-device': deviceId()
        },
        body: JSON.stringify(body)
      });
    } catch(e) {
      throw aiError('network');
    }
    if(resp.status === 429){
      var info = {};
      try { info = await resp.json(); } catch(e){}
      throw aiError('quota', (info && info.message) ? info.message : AI_MSG.quota);
    }
    if(!resp.ok) throw await errorFromResponse(resp, true);
    var data;
    try { data = await resp.json(); } catch(e){ throw aiError('unusable'); }
    if(typeof data.remaining_today === 'number') this._remainingToday = data.remaining_today;
    return readReply(data);
  },

  // BYOK path — key pasted in Settings, straight to the Messages API.
  _byokCall: async function(messages, maxTokens, opts){
    var key = this.getKey();
    if(!key) throw aiError('nokey');
    var payload = {
      model: 'claude-haiku-4-5-20251001',
      max_tokens: maxTokens || 1024,
      messages: messages
    };
    var useSchema = !!(opts && opts.schema) && !this._schemaRejected;
    if(useSchema) payload.output_config = {format:{type:'json_schema', schema: opts.schema}};
    var resp;
    try {
      resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: opts && opts._netSignal,
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: JSON.stringify(payload)
      });
    } catch(e) {
      throw aiError('network');
    }
    if(!resp.ok){
      var be = await errorFromResponse(resp, false);
      // Only when the API rejects the schema request itself (an error about
      // output_config / the JSON schema): stop asking for it on this device and
      // retry once as plain text; tolerant extraction covers the rest. Any other
      // 400 (credit, size, a bad request) is reported as what it is.
      if(be._schema && useSchema){
        this._schemaRejected = true;
        return this._byokCall(messages, maxTokens, opts);
      }
      throw be;
    }
    var data;
    try { data = await resp.json(); } catch(e){ throw aiError('unusable'); }
    return readReply(data);
  }
};

/* ===== SETTINGS — AI KEY ===== */
var aiKeyInput = document.getElementById('ai-key-input');
var aiKeyStatus = document.getElementById('ai-key-status');

function updateAIStatus(overrideKey){
  if(!aiKeyStatus) return;
  // Managed proxy mode: no key needed; the pasted key (if any) is ignored.
  if(proxyUrl()){
    var rem = window.PaceAI && typeof window.PaceAI._remainingToday === 'number';
    aiKeyStatus.textContent = rem
      ? ('AI on — managed by Pace · ' + window.PaceAI._remainingToday + ' left today')
      : 'AI on — managed by Pace (no key needed)';
    aiKeyStatus.style.color = 'var(--creat-hi)';
    return;
  }
  var key = (overrideKey !== undefined) ? overrideKey : (localStorage.getItem('pace.apikey') || '');
  if(key){
    aiKeyStatus.textContent = 'AI on — using Claude';
    aiKeyStatus.style.color = 'var(--creat-hi)';
  } else {
    aiKeyStatus.textContent = 'AI off — using simple sorting';
    aiKeyStatus.style.color = 'var(--ink-faint)';
  }
}

if(aiKeyInput){
  aiKeyInput.value = localStorage.getItem('pace.apikey') || '';
  updateAIStatus();
  // Status follows what's typed; the key itself persists once on blur/change
  // (was: a localStorage write on every keystroke).
  aiKeyInput.addEventListener('input', function(){
    updateAIStatus(aiKeyInput.value.trim());
  });
  aiKeyInput.addEventListener('change', function(){
    var v = aiKeyInput.value.trim();
    if(v){ localStorage.setItem('pace.apikey', v); }
    else { localStorage.removeItem('pace.apikey'); }
    updateAIStatus();
  });
}

document.addEventListener('click', function(e){
  var tab = e.target.closest('[data-tab]');
  if(tab && tab.dataset.tab === 'categories'){
    if(aiKeyInput) aiKeyInput.value = localStorage.getItem('pace.apikey') || '';
    updateAIStatus();
    updateWhisperUI();
  }
});

/* ===== SETTINGS — WHISPER ===== */
var _whisperState = ''; // '' | 'loading' | 'ready' | 'failed' — set by the Whisper module's event
function updateWhisperUI(){
  var tog = document.getElementById('whisper-toggle');
  var knob = document.getElementById('whisper-knob');
  var stat = document.getElementById('whisper-status');
  var lbl = document.getElementById('dump-mic-label');
  var on = localStorage.getItem('pace.whisper') === '1';
  if(tog){
    tog.setAttribute('aria-checked', on ? 'true' : 'false');
    tog.style.background = on ? 'var(--social-hi, #7F77DD)' : 'var(--rule)';
  }
  if(knob) knob.style.transform = on ? 'translateX(18px)' : 'translateX(0)';
  if(stat){
    if(!on){
      stat.textContent = "Using the browser's basic voice";
      stat.style.color = 'var(--ink-faint)';
    } else if(window.__whisperReady){
      stat.textContent = 'Whisper ready';
      stat.style.color = 'var(--creat-hi)';
    } else if(_whisperState === 'loading'){
      stat.textContent = 'Loading the voice model…';
      stat.style.color = 'var(--ink-soft)';
    } else if(_whisperState === 'failed'){
      stat.textContent = "The model didn't load last time — it needs a connection the first time";
      stat.style.color = 'var(--ink-soft)';
    } else {
      stat.textContent = 'Model downloads on first use';
      stat.style.color = 'var(--ink-soft)';
    }
  }
  if(lbl && !(window._isMicListening && window._isMicListening()) && !window._whisperRecording){
    lbl.textContent = on ? 'or speak a brain dump (hq)' : 'or speak a brain dump';
  }
}

function toggleWhisper(){
  var on = localStorage.getItem('pace.whisper') === '1';
  if(on){ localStorage.removeItem('pace.whisper'); }
  else { localStorage.setItem('pace.whisper', '1'); }
  updateWhisperUI();
}
window.toggleWhisper = toggleWhisper;
// Wired here, not with an inline onclick: the page CSP (script-src 'self') blocks inline handlers.
var _whisperTog = document.getElementById('whisper-toggle');
if(_whisperTog) _whisperTog.addEventListener('click', toggleWhisper);
// Explicit hook from the Whisper module in adapter-platform.js (a separate module scope).
document.addEventListener('pace:whisper-status', function(e){
  _whisperState = (e.detail && e.detail.state) || '';
  updateWhisperUI();
});

updateWhisperUI();

/* ===== PHOTO NOTE ===== */
var photoInput = document.getElementById('photo-input');
var cameraBtn  = document.getElementById('dump-camera');
var cameraLbl  = document.getElementById('dump-camera-label');

function resetCameraUI(){
  if(cameraBtn){ cameraBtn.style.opacity=''; cameraBtn.disabled=false; }
  if(cameraLbl) cameraLbl.textContent = 'or photograph a note';
}

if(cameraBtn && photoInput){
  cameraBtn.addEventListener('click', function(){
    var key = localStorage.getItem('pace.apikey');
    if(!key){
      window.Pace.showToast("Photo notes need the AI key — add it in Settings");
      return;
    }
    photoInput.click();
  });

  photoInput.addEventListener('change', function(){
    var file = photoInput.files && photoInput.files[0];
    if(!file){ resetCameraUI(); return; }
    var key = localStorage.getItem('pace.apikey');
    if(!key){ resetCameraUI(); return; }

    cameraBtn.disabled = true;
    cameraBtn.style.opacity = '0.5';
    if(cameraLbl) cameraLbl.textContent = 'reading your note…';

    var img = new Image();
    // The photo is opened through a blob: URL — the page CSP allows img-src 'self' blob:
    // (a data: URL from FileReader is blocked, which made every photo "fail to open").
    var objUrl = URL.createObjectURL(file);
    // A bad/corrupt file must never leave the button stuck on "reading your note…"
    function photoFail(){
      URL.revokeObjectURL(objUrl);
      window.Pace.showToast("Couldn't open that photo — try another one");
      resetCameraUI();
      photoInput.value = '';
    }
    img.onerror = photoFail;
    (function(){
      img.onload = function(){
        URL.revokeObjectURL(objUrl);
        var MAX = 1200;
        var w = img.width, h = img.height;
        if(w > MAX || h > MAX){
          if(w > h){ h = Math.round(h * MAX / w); w = MAX; }
          else { w = Math.round(w * MAX / h); h = MAX; }
        }
        var canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        var b64 = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];

        window.PaceAI.claudeCall([{
          role: 'user',
          content: [
            {type:'image', source:{type:'base64', media_type:'image/jpeg', data: b64}},
            {type:'text', text:
              'You read a photo for Pace, a gentle task app. The photo may be a handwritten note, ' +
              'whiteboard, sticky notes, a screenshot, a printed page, or a scene.\n' +
              'Extract the task-relevant content as plain text, one item per line, keeping the ' +
              'writer’s own wording where legible. If a word is illegible or ambiguous, give ' +
              'your best guess followed by (?). Ignore logos, decoration and unrelated background.\n' +
              'If the image contains no readable to-do content at all, reply with exactly NO_TASKS ' +
              'and nothing else.\n' +
              'Otherwise reply with ONLY the extracted lines — no commentary, no headers.'}
          ]
        }], 1024)
        .then(function(text){
          text = String(text || '').trim();
          if(!text || text === 'NO_TASKS' || text.indexOf('NO_TASKS') === 0){
            // Ask instead of guessing — the user knows what the photo meant.
            window.Pace.showToast("I couldn't make out tasks in that photo — type or say what it was about?");
            var taAsk = document.getElementById('dump-textarea');
            if(taAsk) taAsk.focus();
            return;
          }
          var ta = document.getElementById('dump-textarea');
          var existing = ta.value;
          var sep = existing && !existing.endsWith('\n') ? '\n' : '';
          ta.value = existing + sep + text;
          window.Pace.showToast(text.indexOf('(?)') > -1
            ? "Note added — I marked words I wasn't sure of with (?)"
            : "Note added — read it over, then sort.");
        })
        .catch(function(e){
          var msg = e && e.message ? e.message : "Couldn't read the photo — try again";
          window.Pace.showToast(msg);
        })
        .finally(function(){
          resetCameraUI();
          photoInput.value = '';
        });
      };
      img.src = objUrl;
    })();
  });
}

})();

/* (The old focus-injection wrapper that appended a hint after the user's dump is
   gone: buildDumpPrompt(text, focusCategory) now puts the focus in the
   instructions, outside the delimited dump.) */
