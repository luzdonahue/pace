/* ===== STORE ===== */
import { localDateStr, localDayOfISO } from './core-dates.js';
import { checkinForDay } from './core-rank.js';
var STORE_KEY = 'pace.state.v1';

function uid(){ return Math.random().toString(36).slice(2,10); }

var DEFAULT_TASKS = [
  {id:uid(),name:'Call pharmacy — refill',category:'health',priority:1,energy:'body',capacity:'low',types:['physical','admin'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Rest window — protect it',category:'selfcare',priority:2,energy:'body',capacity:'low',types:['physical'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Film a TikTok',category:'creative',priority:3,energy:'mind',capacity:'high',types:['creative','cognitive'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Commission artwork',category:'creative',priority:3,energy:'mind',capacity:'med',types:['creative'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Audit finances',category:'admin',priority:3,energy:'mind',capacity:'med',types:['cognitive','admin'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Text mum back',category:'social',priority:4,energy:'both',capacity:'low',types:['social','emotional'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},
  {id:uid(),name:'Water the garden',category:'home',priority:5,energy:'body',capacity:'low',types:['physical'],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null}
];

var DEFAULT_STATE = {
  tasks: [],   // 3.4: first-run starts EMPTY; demo tasks are opt-in via "Load sample data" in Settings
  profile: {name:'', intention:''},
  categories: ['health','selfcare','creative','work','admin','home','social'],
  categoryParents: {},
  checkins: [],
  goals: [],
  wins: [],
  events: [],  // item 4: append-only interaction log (no task text)
  prefs: {reminders:false, flare:false, medTasks:3},
  onboarded: false,
  lastCheckinDate: null,
  dayConvention: 'local' // dates in this state are the user's LOCAL days (see migrateLegacyDays)
};

/* A saved state worth keeping: onboarded, or holding any task or check-in.
   A fresh not-yet-onboarded default is not. */
function holdsRealData(json){
  try {
    var s = JSON.parse(json);
    return !!(s && (s.onboarded === true || (Array.isArray(s.tasks) && s.tasks.length) || (Array.isArray(s.checkins) && s.checkins.length)));
  } catch(e){ return false; }
}

/* ===== STORAGE ADAPTER =====
   localStorage stays the fast, synchronous mirror the app reads at boot.
   IndexedDB (database "pace", object store "kv", key "state") is the durable
   replica — it survives iOS evicting localStorage. Every save writes to both.
   State is kept in IDB as the same JSON string written to localStorage, so a
   plain string comparison is a deep compare. */
var storageAdapter = {
  _db: null,
  _idbOk: false,
  _errFns: [],
  onPersistError: function(fn){ this._errFns.push(fn); },
  _fail: function(err){
    this._errFns.forEach(function(fn){ try{ fn(err); }catch(e){} });
  },
  _openDb: function(){
    return new Promise(function(resolve, reject){
      if(!window.indexedDB){ reject(new Error('IndexedDB unavailable')); return; }
      var req;
      try { req = indexedDB.open('pace', 1); }
      catch(e){ reject(e); return; }
      req.onupgradeneeded = function(){
        var db = req.result;
        if(!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = function(){ resolve(req.result); };
      req.onerror = function(){ reject(req.error || new Error('IndexedDB open failed')); };
      req.onblocked = function(){ reject(new Error('IndexedDB open blocked')); };
    });
  },
  _idbGet: function(){
    var db = this._db;
    return new Promise(function(resolve, reject){
      var tx = db.transaction('kv', 'readonly');
      var req = tx.objectStore('kv').get('state');
      req.onsuccess = function(){ resolve(typeof req.result === 'string' ? req.result : null); };
      req.onerror = function(){ reject(req.error || new Error('IndexedDB read failed')); };
    });
  },
  _idbPut: function(json){
    var db = this._db;
    return new Promise(function(resolve, reject){
      var tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(json, 'state');
      tx.oncomplete = function(){ resolve(); };
      tx.onerror = function(){ reject(tx.error || new Error('IndexedDB write failed')); };
      tx.onabort = function(){ reject(tx.error || new Error('IndexedDB write aborted')); };
    });
  },
  /* Boot/recovery. Always resolves — the app must never fail to boot
     because of this layer. On any failure the app simply runs on
     localStorage alone and the error hook fires.
     Nothing is persisted until init has settled (see write): the app may boot
     on a fresh default before a slow IndexedDB answers, and that default must
     never reach either copy. `restored` tells the caller that localStorage was
     replaced from the durable copy, so the app should load again. */
  _settled: false,
  _held: false,
  restored: false,
  INIT_GIVE_UP_MS: 15000, // IndexedDB that never answers: run on localStorage alone after this
  init: function(){
    var self = this;
    var done = false;
    var work = self._openDb().then(function(db){
      if(done){ try{ db.close(); }catch(e){} return; } // gave up on it already
      self._db = db;
      self._idbOk = true;
      return self._idbGet().then(function(idbJson){
      var lsJson = null;
      try { lsJson = localStorage.getItem(STORE_KEY); } catch(e){}
      if(lsJson && !idbJson){
        // Existing user, first run with this feature: copy to IDB, read it
        // back, deep-compare; only if identical mark migration done.
        // The localStorage copy is never deleted or modified.
        return self._idbPut(lsJson).then(function(){ return self._idbGet(); }).then(function(echo){
          if(echo === lsJson){
            try { localStorage.setItem('pace.migrated.v1', '1'); } catch(e){}
          }
        });
      }
      if(idbJson && (!lsJson || (lsJson !== idbJson && holdsRealData(idbJson) && !holdsRealData(lsJson)))){
        // localStorage was evicted (or holds only an empty, not-onboarded
        // default) — restore it from the durable copy before the app loads.
        // This is the entire point of the feature.
        try { localStorage.setItem(STORE_KEY, idbJson); self.restored = true; }
        catch(e){ self._fail(e); }
      }
      // Both hold real data → localStorage wins (it's the live mirror); IDB
      // catches up on the next write. Both empty → brand-new user.
      });
    }).catch(function(err){
      if(done) return;
      self._idbOk = false;
      self._db = null;
      self._fail(err);
    });
    var giveUp = new Promise(function(resolve){
      setTimeout(function(){
        if(done) return;
        self._idbOk = false; self._db = null;
        self._fail(new Error('IndexedDB did not answer'));
        resolve();
      }, self.INIT_GIVE_UP_MS);
    });
    return Promise.race([work, giveUp]).then(function(){ done = true; self._settled = true; });
  },
  /* Writes asked for before init settled were held in memory; true if any were. */
  hadHeldWrites: function(){ var h = this._held; this._held = false; return h; },
  read: function(){
    try { return localStorage.getItem(STORE_KEY); } catch(e){ return null; }
  },
  write: function(state){
    if(!this._settled){ this._held = true; return; } // see init: never persist before it settles
    var json;
    try { json = JSON.stringify(state); }
    catch(e){ this._fail(e); return; }
    try { localStorage.setItem(STORE_KEY, json); }
    catch(e){ this._fail(e); }
    if(this._idbOk && this._db){
      var self = this;
      this._idbPut(json).catch(function(err){ self._fail(err); });
    }
  }
};

/* ===== TASK SHAPE + HEALING =====
   The statuses the app actually renders: Today ('today', hidden while
   notTodayUntil > today), Someday ('someday') and done. Anything else would be
   an invisible task, so healTask maps it onto one of these. */
var TASK_STATUSES = ['today','someday','done'];
var LEGACY_STATUS = {'backlog':'someday', 'not-today':'today'};
var ENERGIES = ['body','mind','both'];
var CAPACITIES = ['low','med','high'];
var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNum(v){ return typeof v === 'number' && isFinite(v); }

/* Local calendar day n days after a local 'YYYY-MM-DD' (DST-safe: built from parts). */
function addDaysLocal(dayStr, n){
  var p = String(dayStr).split('-');
  return localDateStr(new Date(+p[0], +p[1]-1, +p[2] + n));
}

/* Repair one task in place so every screen and the ranking can rely on its
   shape. Used on every load (old data) and on import (untrusted data).
   Known fields are type-checked; unknown extra fields are kept untouched. */
function healTask(t){
  if(typeof t.id !== 'string' || !t.id) t.id = uid();
  if(typeof t.name !== 'string') t.name = String(t.name == null ? '' : t.name);
  if(LEGACY_STATUS[t.status]) t.status = LEGACY_STATUS[t.status];
  if(TASK_STATUSES.indexOf(t.status) === -1) t.status = 'someday'; // visible, never lost
  var pr = Math.round(Number(t.priority));
  t.priority = (pr >= 1 && pr <= 5) ? pr : 3;
  if(ENERGIES.indexOf(t.energy) === -1) t.energy = 'both';
  if(CAPACITIES.indexOf(t.capacity) === -1) t.capacity = 'med';
  if(!Array.isArray(t.types)) t.types = [];
  t.types = t.types.filter(function(x){ return typeof x === 'string'; });
  if(typeof t.why !== 'string') t.why = '';
  if(!Array.isArray(t.notes)) t.notes = [];
  t.notes = t.notes.filter(function(x){ return typeof x === 'string'; });
  if(t.emotion !== null && typeof t.emotion !== 'string') t.emotion = null;
  if(typeof t.createdAt !== 'string') t.createdAt = new Date().toISOString();
  if(t.completedAt !== null && typeof t.completedAt !== 'string') t.completedAt = null;
  if(t.status === 'done' && !t.completedAt) t.completedAt = t.createdAt;
  // newer optional fields: keep when well-typed, drop when not
  if('notTodayUntil' in t && !(typeof t.notTodayUntil === 'string' && DAY_RE.test(t.notTodayUntil))) delete t.notTodayUntil;
  if('staleSnooze' in t && !(typeof t.staleSnooze === 'string' && DAY_RE.test(t.staleSnooze))) delete t.staleSnooze;
  if('rankDay' in t && !(typeof t.rankDay === 'string' && DAY_RE.test(t.rankDay))) delete t.rankDay;
  if('nudge' in t) delete t.nudge; // retired: a manual move no longer changes a task's score
  if('groupId' in t && !(typeof t.groupId === 'string' && t.groupId)) delete t.groupId;
  ['rank','groupSeq','topSince','minutesAtTop'].forEach(function(k){ if(k in t && !isNum(t[k])) delete t[k]; });
  ['puntCount','repeatCount','minutesGiven'].forEach(function(k){
    if(k in t){ if(isNum(t[k]) && t[k] >= 0) t[k] = Math.round(t[k]); else delete t[k]; }
  });
  if('puntLog' in t){
    if(Array.isArray(t.puntLog)) t.puntLog = t.puntLog.filter(function(x){ return typeof x === 'string'; });
    else delete t.puntLog;
  }
  if('letGo' in t && typeof t.letGo !== 'boolean') t.letGo = !!t.letGo;
  return t;
}

/* ===== LEGACY DAY MIGRATION =====
   Before dayConvention:'local', Pace stored days as UTC dates
   (toISOString().slice(0,10)). Stored timestamps (completedAt, events[].t) were
   always full ISO strings and need nothing. The day-only fields are re-dated
   once, as gently as the data allows:
   - check-ins (and lastCheckinDate / lastActiveDate) are re-dated exactly when a
     matching 'checkin' / 'day_opened' event with its full timestamp exists;
   - otherwise lastCheckinDate counts as "checked in today" when the OLD rule
     would also have said so (it equals today's local date or today's UTC date,
     or lies in the future), so nobody is asked to check in twice on upgrade day.
   Anything else is left as it was (at most one day off in old weekly history).
   The one place that reads a UTC day on purpose is legacyUtcDay below — it
   interprets old data and is never used to decide a day for new data. */
function legacyUtcDay(iso){ return typeof iso === 'string' ? iso.slice(0,10) : ''; }

function migrateLegacyDays(s, now){
  now = now || new Date();
  var today = localDateStr(now);
  var utcToday = legacyUtcDay(now.toISOString());
  var events = Array.isArray(s.events) ? s.events : [];
  var ciEvents = events.filter(function(e){ return e && e.type === 'checkin' && typeof e.t === 'string'; });
  var lastCiMatched = false;
  // 1. pair check-ins with their 'checkin' events, newest first
  var i = s.checkins.length - 1, j = ciEvents.length - 1;
  while(i >= 0 && j >= 0){
    var c = s.checkins[i], e = ciEvents[j];
    var same = c && c.date === legacyUtcDay(e.t) &&
      ['energy','focus','pain','mood'].every(function(k){ return e[k] === undefined || e[k] === c[k]; });
    if(!same) break;
    c.date = localDayOfISO(e.t) || c.date;
    if(!c.at) c.at = e.t;
    if(i === s.checkins.length - 1 && j === ciEvents.length - 1) lastCiMatched = true;
    i--; j--;
  }
  // 2. lastCheckinDate
  var L = s.lastCheckinDate;
  if(typeof L === 'string' && L){
    var lastEv = ciEvents[ciEvents.length - 1];
    if(lastEv && legacyUtcDay(lastEv.t) === L){
      s.lastCheckinDate = localDayOfISO(lastEv.t);
    } else if(lastCiMatched && s.checkins.length){
      s.lastCheckinDate = s.checkins[s.checkins.length - 1].date;
    } else if(L === today || L === utcToday || L > today){
      s.lastCheckinDate = today;
    }
  }
  // 3. lastActiveDate (only decides whether rollover runs; rollover is harmless)
  var A = s.lastActiveDate;
  if(typeof A === 'string' && A){
    var opened = events.filter(function(e){ return e && e.type === 'day_opened' && typeof e.t === 'string'; });
    var lastOpen = opened[opened.length - 1];
    if(lastOpen && legacyUtcDay(lastOpen.t) === A) s.lastActiveDate = localDayOfISO(lastOpen.t);
    else if(A > today) s.lastActiveDate = today;
  }
  s.dayConvention = 'local';
}

var SAVE_SOON_MS = 400; // typing: save this long after the last keystroke
var store = {
  _state: null,
  load: function(){
    try {
      var raw = storageAdapter.read();
      if(raw){ this._state = JSON.parse(raw); }
      else { this._state = JSON.parse(JSON.stringify(DEFAULT_STATE)); }
    } catch(e){ this._state = JSON.parse(JSON.stringify(DEFAULT_STATE)); }
    // migrate old states
    var s = this._state;
    if(!s.goals) s.goals=[];
    if(!s.wins) s.wins=[];
    if(!s.prefs) s.prefs={reminders:false,flare:false,medTasks:3};
    if(!s.categoryParents) s.categoryParents={};
    if(!('lastActiveDate' in s)) s.lastActiveDate = null; // 3.1: day rollover guard
    // heal sparse states (e.g. hand-edited imports) so nothing crashes later
    if(!Array.isArray(s.tasks)) s.tasks=[];
    if(!Array.isArray(s.checkins)) s.checkins=[];
    if(!s.profile) s.profile={name:'',intention:''};
    if(!Array.isArray(s.categories) || !s.categories.length) s.categories=['health','selfcare','creative','work','admin','home','social'];
    // S3: clamp goal.color on every boot — guards against bad values from old imports
    if(Array.isArray(s.goals)) s.goals.forEach(function(g){
      if(g && !/^#[0-9A-Fa-f]{3,8}$/.test(g.color||'')) g.color='#999999'; // also heals a MISSING color, matching sanitizeState
    });
    // item 4: event log — migrate existing installs
    if(!Array.isArray(s.events)) s.events=[];
    // heal tasks from older versions/imports: no invisible statuses, no
    // undefined energy/capacity/priority reaching the ranking
    s.tasks = s.tasks.filter(function(t){ return t && typeof t === 'object'; });
    s.tasks.forEach(healTask);
    s.checkins = s.checkins.filter(function(c){ return c && typeof c === 'object'; });
    // days used to be UTC dates — re-date them once as local days
    if(s.dayConvention !== 'local') migrateLegacyDays(s, new Date());
    return this._state;
  },
  save: function(){
    if(this._soon){ clearTimeout(this._soon); this._soon = null; } // a full save covers a pending one
    storageAdapter.write(this._state); // write-through: localStorage + IndexedDB; failures fire onPersistError
  },
  /* Typing: a save writes the whole state (slow on a big account), so text fields
     change the state in memory at once and save SAVE_SOON_MS after the last
     keystroke. flush() saves a pending change now: called on blur, drawer close,
     screen change, page hidden and pagehide, so nothing typed is ever lost. */
  _soon: null,
  saveSoon: function(){
    var self = this;
    if(this._soon) clearTimeout(this._soon);
    this._soon = setTimeout(function(){ self._soon = null; self.save(); }, SAVE_SOON_MS);
  },
  flush: function(){ if(this._soon) this.save(); },
  get: function(){ return this._state; },
  updateTask: function(id, patch){ if(this._patchTask(id, patch)) this.save(); },
  /* The same change, saved a moment later (for text typed into a field). */
  updateTaskSoon: function(id, patch){ if(this._patchTask(id, patch)) this.saveSoon(); },
  _patchTask: function(id, patch){
    var t = this._state.tasks.find(function(x){return x.id===id;});
    if(t){
      // An explicit move (to Today, Someday or done) ends a "not today" pause.
      if(patch && 'status' in patch && !('notTodayUntil' in patch)) delete t.notTodayUntil;
      // A priority change from anywhere but the list view's own move (drawer, swipe-sort,
      // the stale "lower" nudge, a merge) ends any manual order: that order was made
      // inside the old band and means nothing in the new one.
      if(patch && 'priority' in patch && patch.priority !== t.priority){ delete t.nudge; delete t.rank; delete t.rankDay; }
      // notTodayUntil: null (or undefined) in a patch means "end the pause": remove it.
      if(patch && 'notTodayUntil' in patch && patch.notTodayUntil == null){
        delete t.notTodayUntil; patch = Object.assign({}, patch); delete patch.notTodayUntil;
      }
      Object.assign(t, patch);
      return true;
    }
    return false;
  },
  /* "Not today": hide the task until tomorrow (local day), count the punt,
     move it to the end of the list. Status stays 'today'; isOnPlate() hides it
     and rolloverTasks() clears the pause once its day has come. */
  markNotToday: function(id){
    var tasks = this._state.tasks;
    var idx = tasks.findIndex(function(x){return x.id===id;});
    if(idx < 0) return null;
    var task = tasks.splice(idx,1)[0];
    task.puntCount = (task.puntCount||0) + 1;
    task.puntLog = (task.puntLog||[]).concat([new Date().toISOString()]);
    task.notTodayUntil = addDaysLocal(localDateStr(), 1);
    tasks.push(task);
    this.save();
    return task;
  },
  addTask: function(task){
    this._state.tasks.push(task);
    this.save();
  },
  /* 2B: atomic swap — newTasks in (at the parent's position), parent out,
     ONE save. Never addTask-per-child followed by a delete: a crash
     mid-sequence must never persist parent and children together. */
  replaceTask: function(id, newTasks){
    var i = this._state.tasks.findIndex(function(x){return x.id===id;});
    if(i < 0) return false;
    Array.prototype.splice.apply(this._state.tasks, [i,1].concat(newTasks));
    this.save();
    return true;
  },
  saveCheckin: function(ci){
    this._state.checkins.push(ci);
    this._state.lastCheckinDate = localDateStr();
    this.save();
  },
  /* item 4: returns today's check-in capacity level (string e.g. 'low'|'med'|'high') or null */
  _checkinLevel: function(){
    var ci = checkinForDay(this._state, localDateStr());
    return ci ? (ci.capacity || null) : null;
  },
  /* item 4: append one event; cap at 5000 (drop oldest 500 on overflow).
     Events MUST NOT carry task names/text — stays safe to export and share. */
  logEvent: function(type, payload){
    var s = this._state;
    if(!Array.isArray(s.events)) s.events=[];
    var ev = Object.assign({t: new Date().toISOString(), type: type}, payload);
    s.events.push(ev);
    if(s.events.length > 5000) s.events.splice(0, 500); // drop oldest 500
    this.save();
  }
};

/* Sample goals — opt-in only, added by "Load sample data" alongside the
   sample tasks. First run starts with no goals at all. */
var SAMPLE_GOALS = [
  {id:'sample-g1',name:'Steady my health routine',why:'Small, regular care adds up — even on low days.',pct:0,color:'#EF9F27',expanded:false,
   tasks:['Note how I feel each day','Book the next appointment'],
   nextTask:{name:'Write down how today feels',category:'health',priority:3}},
  {id:'sample-g2',name:'Make something just for me',why:'Creating reminds me I am more than my to-do list.',pct:0,color:'#1D9E75',expanded:false,
   tasks:['Gather supplies','Ten quiet minutes of making'],
   nextTask:{name:'Ten minutes on a small creative thing',category:'creative',priority:3}},
  {id:'sample-g3',name:'Get on top of money admin',why:'Less money worry leaves more room for everything else.',pct:0,color:'#D85A30',expanded:false,
   tasks:['List the regular bills','Open the banking app'],
   nextTask:{name:'Open the banking app and just look',category:'admin',priority:3}}
];

/* 3.4: Inject demo tasks (and sample goals) on demand (Settings → "Load sample data").
   Safe to call multiple times — uses a name-based duplicate check for tasks and
   an id check for goals, so existing real tasks/goals are never wiped or duplicated.
   Returns the number of tasks + goals added. */
function loadSampleData(){
  var s = store.get();
  var existingNames = {};
  s.tasks.forEach(function(t){ existingNames[t.name] = 1; });
  var added = 0;
  DEFAULT_TASKS.forEach(function(tmpl){
    if(existingNames[tmpl.name]) return; // already present (idempotent)
    s.tasks.push(Object.assign({}, tmpl, {id: uid(), createdAt: new Date().toISOString()}));
    added++;
  });
  if(!Array.isArray(s.goals)) s.goals = [];
  var goalIds = {};
  s.goals.forEach(function(g){ if(g) goalIds[g.id] = 1; });
  SAMPLE_GOALS.forEach(function(g){
    if(goalIds[g.id]) return;
    s.goals.push(JSON.parse(JSON.stringify(g)));
    added++;
  });
  if(added > 0) store.save();
  return added;
}

/* S4: sanitizeState — run on import only (never on live state).
   Deep-clones the incoming object, type-checks each field, and drops/clamps
   bad values so nothing untrusted reaches the render layer. Keeps every
   status/field the app really uses, so export → import is a round trip.
   Pure function — no side-effects, no global reads. */
function sanitizeState(state){
  if(!state || typeof state !== 'object') return state;
  var s = JSON.parse(JSON.stringify(state)); // deep clone — never mutate caller's object
  var validCats = ['health','selfcare','creative','work','admin','home','social'];
  // tasks
  if(!Array.isArray(s.tasks)) s.tasks=[];
  s.tasks = s.tasks.filter(function(t){ return t && typeof t === 'object' && !Array.isArray(t); });
  s.tasks.forEach(function(t){
    healTask(t);
    if(validCats.indexOf(t.category)===-1) t.category='admin';
  });
  // goals — S3: validate color (attr-injection via imported backups)
  if(!Array.isArray(s.goals)) s.goals=[];
  s.goals = s.goals.filter(function(g){ return g && typeof g === 'object'; });
  s.goals.forEach(function(g){
    if(typeof g.id !== 'string') g.id='';
    if(typeof g.name !== 'string') g.name=String(g.name||'');
    if(!/^#[0-9A-Fa-f]{3,8}$/.test(g.color)) g.color='#999999';
    if(typeof g.why !== 'string') g.why='';
    var pct=g.pct; g.pct=(typeof pct==='number'&&pct>=0&&pct<=100)?pct:0;
    g.expanded = g.expanded === true;
    if(!Array.isArray(g.tasks)) g.tasks=[];
    g.tasks = g.tasks.filter(function(x){ return typeof x === 'string'; });
    if(g.nextTask && typeof g.nextTask === 'object'){
      var nt = g.nextTask;
      if(typeof nt.name !== 'string') nt.name = String(nt.name||'');
      if(validCats.indexOf(nt.category)===-1) nt.category='admin';
      var np = Math.round(Number(nt.priority)); nt.priority = (np>=1&&np<=5)?np:3;
    } else { g.nextTask = null; }
  });
  // checkins
  if(!Array.isArray(s.checkins)) s.checkins=[];
  s.checkins = s.checkins.filter(function(c){ return c && typeof c === 'object'; });
  s.checkins.forEach(function(c){
    ['energy','focus','pain','mood'].forEach(function(k){
      var v=c[k]; c[k]=(typeof v==='number')?Math.max(0,Math.min(10,v)):0;
    });
    // capacity is the check-in LEVEL ('low'|'med'|'high'), not a number
    if(CAPACITIES.indexOf(c.capacity)===-1) c.capacity='med';
    if(typeof c.date !== 'string') c.date='';
    if(c.focusCategory != null && validCats.indexOf(c.focusCategory)===-1) c.focusCategory=null;
    if('at' in c && typeof c.at !== 'string') delete c.at;
  });
  // day markers
  ['lastCheckinDate','lastActiveDate'].forEach(function(k){
    if(k in s && !(s[k] === null || (typeof s[k] === 'string' && DAY_RE.test(s[k])))) s[k] = null;
  });
  if(s.dayConvention !== 'local') delete s.dayConvention; // old backup → migrated on load
  if(s.events != null && !Array.isArray(s.events)) s.events = [];
  return s;
}

export { STORE_KEY, uid, DEFAULT_TASKS, DEFAULT_STATE, SAMPLE_GOALS, storageAdapter, store, loadSampleData, sanitizeState,
         healTask, migrateLegacyDays, addDaysLocal, holdsRealData };
