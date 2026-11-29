/* ===== SAME TASK? — matching and merging repeats =====
   Pure functions only: no DOM, no store import, no clock reads (callers pass todayStr).
   Owner's rule 4: when something the person says repeats a task that is already open
   (on Today, paused with "not today", or in Someday), it is merged into that task
   instead of becoming a duplicate, and the merge adds weight.

   THE GOVERNING PRINCIPLE: the app must never lose or hide something the user said.
   When unsure, keep it as its own task. A missed merge leaves a duplicate the person
   can tidy; a wrong merge hides a task they said (the evening dose of their meds). */

/* ---------- normalising ----------
   Words that carry no action or object: articles, pronouns, little linking words,
   speech filler, and only the today/tomorrow/now family of timing words.
   "I need to just call the bank today" and "Call the bank" are the same task.
   NOT stop words, because they change which task it is: time of day and week words
   (morning/evening, week/weekend, next), make/go/do/have, and negations (don't, not,
   never, stop, cancel), and other people's pronouns (him, her, them, his, their) —
   "take my evening meds" is not "take my morning meds", "call him back" is not "call them back". */
var STOP = {};
('a an the my mine me i im ive id you your our we us it its is are am be been was were ' +
 'to for of on in at by from with about re regarding and or but so then also again ' +
 'this that these those some any all ' +
 'need needs needed got gotta gonna going must should could would can will want wanna ' +
 'just really actually still maybe please probably definitely finally try trying ' +
 'um uh erm like okay ok oh well yeah ' +
 'today tonight tomorrow asap soon now later').split(' ').forEach(function(w){ STOP[w] = 1; });
/* Reminder phrasing is not a negation: "don't forget to call Dave" is "Call Dave". */
var REMINDER = /\b(?:don'?t|do not) forget(?: to)?\b|\bremember to\b|\bmake sure(?: to| that)?\b/g;

/* Light stemming, so "refills", "plants", "cleaning" and "dishes" meet their roots. */
function stem(w){
  if(w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if(w.length > 5 && /ing$/.test(w)){ w = w.slice(0, -3); return /([b-df-hj-np-tv-z])\1$/.test(w) ? w.slice(0, -1) : w; }
  if(w.length > 4 && /ed$/.test(w) && !/eed$/.test(w)){ w = w.slice(0, -2); return /([b-df-hj-np-tv-z])\1$/.test(w) ? w.slice(0, -1) : w; }
  if(w.length > 4 && /(ches|shes|xes|sses|zes)$/.test(w)) return w.slice(0, -2);
  if(w.length > 3 && /s$/.test(w) && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/* A name with letters outside the Latin alphabet, or emoji, matches only on exact
   (normalised) equality: our stop words and stemming are English, and "Call 妈妈"
   is not "Call 医生". */
var NON_LATIN = /(?![\p{Script=Latin}])\p{L}|\p{Extended_Pictographic}/u;
function prep(text){
  return String(text == null ? '' : text).normalize('NFC').toLowerCase()
    .replace(/[\u2018\u2019\u02bc`´]/g, "'");
}
/* The whole name, normalised for exact comparison: case, punctuation and spacing ignored. */
function exactKey(text){
  return prep(text).replace(/[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}]+/gu, ' ').trim();
}

/* The content words of a task name, as a sorted list without repeats.
   A possessive stays marked ("mum's doctor" → mum's, doctor): the doctor is the
   one being called, so it is not the same task as "Call mum". */
function contentWords(text){
  var t = prep(text)
    .replace(REMINDER, ' ')
    .replace(/(\p{L})s'(?=\s|$)/gu, "$1's")       // plural possessive: "parents' house" → parent's
    .replace(/'(?!s(?![\p{L}\p{N}]))/gu, '')         // other apostrophes: don't → dont
    .replace(/[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}']+/gu, ' ');
  var seen = {}, out = [];
  t.split(' ').forEach(function(w){
    if(!w) return;
    var poss = /'s$/.test(w);
    var base = poss ? w.slice(0, -2) : w.replace(/'/g, '');
    if(!base || STOP[base]) return;
    var k = (NON_LATIN.test(base) ? base : stem(base)) + (poss ? "'s" : '');
    if(!seen[k]){ seen[k] = 1; out.push(k); }
  });
  return out.sort();
}

/* How alike two names are: {shared, score, exact, plain}. score is the share of all
   their content words that both have (1 = the same words); exact means the whole
   names are equal once case and punctuation are ignored; plain means both are in
   the Latin alphabet with no emoji. */
function likeness(a, b){
  var ka = exactKey(a), kb = exactKey(b);
  var res = { shared: 0, score: 0, exact: !!ka && ka === kb, plain: !NON_LATIN.test(ka) && !NON_LATIN.test(kb) };
  var A = contentWords(a), B = contentWords(b);
  if(!A.length || !B.length) return res;
  var inB = {}; B.forEach(function(w){ inB[w] = 1; });
  res.shared = A.filter(function(w){ return inB[w]; }).length;
  res.score = res.shared / (A.length + B.length - res.shared);
  return res;
}

/* Thresholds — when unsure, keep it as its own task:
   - the same whole name (case and punctuation aside) always matches;
   - a name with non-Latin letters or emoji matches only that way;
   - otherwise at least MIN_SHARED shared content words (even when they are all the
     words) AND at most one word in four that differs ("Call the bank about the card"
     ~ "Call the bank about the card fee", but not "Call mum" ~ "Call mum's doctor",
     nor "Morning walk" ~ "Evening walk"). */
var MATCH = { MIN_SHARED: 2, MIN_SCORE: 0.75 };

function isMatch(l){
  if(l.exact) return true;
  if(!l.plain) return false;
  return l.shared >= MATCH.MIN_SHARED && l.score >= MATCH.MIN_SCORE;
}

/* Are these two names the same task? */
function sameTask(a, b){ return isMatch(likeness(a, b)); }

/* Is this task open, so a repeat should merge into it? Today (paused or not) or Someday.
   Done and let-go tasks never are: saying a finished thing again is usually a new occurrence. */
function isOpen(t){ return !!t && (t.status === 'today' || t.status === 'someday') && !t.letGo; }

/* The open task that `item` ({name} or a string) repeats, or null. The closest match
   wins; on a tie a task on Today beats one in Someday, then the most recent. */
function findSameTask(item, tasks){
  var name = typeof item === 'string' ? item : (item && (item.name || item.title));
  if(!name || !Array.isArray(tasks)) return null;
  var best = null, bestL = null;
  tasks.forEach(function(t){
    if(!isOpen(t) || !t.name) return;
    var l = likeness(name, t.name);
    if(!isMatch(l)) return;
    if(!best || better(t, l, best, bestL)){ best = t; bestL = l; }
  });
  return best;
}
function better(t, l, b, bl){
  if(l.score !== bl.score) return l.score > bl.score;
  if((t.status === 'today') !== (b.status === 'today')) return t.status === 'today';
  return String(t.createdAt || '') > String(b.createdAt || '');
}

/* ---------- AI-assisted matching ----------
   The dump prompt shows the model a short list of the person's open tasks under
   client-side aliases ("t1", "t2"…), never real ids. Today's tasks come first, then
   the most recent, capped at OPEN_LIST_MAX tasks and OPEN_LIST_CHARS characters. Returns {list:[{alias,name}], byAlias:{alias:id}}. */
var OPEN_LIST_MAX = 60;
var OPEN_LIST_CHARS = 3000; // and at most this many characters in all, so a long list never crowds out the dump
function aliasOpenTasks(tasks, max){
  max = max || OPEN_LIST_MAX;
  var open = (Array.isArray(tasks) ? tasks : []).filter(function(t){ return isOpen(t) && t.name && t.id; });
  open.sort(function(a, b){
    var at = a.status === 'today' ? 0 : 1, bt = b.status === 'today' ? 0 : 1;
    if(at !== bt) return at - bt;
    var ca = String(a.createdAt || ''), cb = String(b.createdAt || '');
    return ca < cb ? 1 : ca > cb ? -1 : 0;
  });
  var list = [], byAlias = {}, chars = 0;
  for(var i = 0; i < open.length && list.length < max; i++){
    var alias = 't' + (list.length + 1);
    var name = String(open[i].name).replace(/\s+/g, ' ').trim().slice(0, 120);
    var line = alias.length + 2 + name.length + 1; // "t1: name\n"
    if(chars + line > OPEN_LIST_CHARS) break; // in priority order, so today's tasks are kept first
    chars += line;
    list.push({ alias: alias, name: name });
    byAlias[alias] = open[i].id;
  }
  return { list: list, byAlias: byAlias };
}

/* Which open task does this dump item repeat? item.same_as (from the model) counts
   only when it is one of this request's aliases and that task is still open;
   otherwise the matcher decides. Returns {task, via:'ai'|'match'} or null. */
function resolveSameTask(item, tasks, byAlias){
  var sa = item && item.same_as;
  if(typeof sa === 'string' && byAlias && Object.prototype.hasOwnProperty.call(byAlias, sa)){
    var id = byAlias[sa];
    var t = (tasks || []).find(function(x){ return x && x.id === id; });
    // With no content word in common the model may be guessing: only a suggestion,
    // shown with merge not selected (when unsure, keep it as its own task).
    if(isOpen(t)) return { task: t, via: 'ai', suggested: !sharesWord(item, t.name) };
    if(t) return null; // the model was sure, but that task has been finished since: keep the item as new
  }
  var m = findSameTask(item, tasks);
  return m ? { task: m, via: 'match' } : null;
}

function sharesWord(item, name){
  var mine = {}; contentWords(name).forEach(function(w){ mine[w.replace(/'s$/, '')] = 1; });
  var said = (item && item._names) || [item && (item.name || item.title)];
  return said.some(function(n){ return contentWords(n).some(function(w){ return mine[w.replace(/'s$/, '')]; }); });
}

/* ---------- one dump ----------
   Items in one dump become one item ONLY when the matcher says they are the same task
   as the item that is kept (the first wording). Sharing a same_as alias, or repeating
   the same open task, is never enough: "Call the bank about the card" and "Email the
   bank statement" may both belong to "Sort out bank", but they are two things the
   person said, so each keeps its own row, its own merge and its own "keep separate".
   Saying it twice counts as said loudly: the stronger priority, one step up (never
   below 1), with the whys combined. Spoken order is kept; inputs are not changed.
   Each result carries _saidTimes (how many sayings it stands for), _names (every
   wording it stands for) and _statedPriority (the strongest priority as said, before
   the said-loudly step, which a merge into an existing task uses instead). */
function collapseDuplicates(items, byAlias){
  var groups = [];
  (Array.isArray(items) ? items : []).forEach(function(it){
    if(!it || !it.name) return;
    var g = groups.find(function(g){ return sameTask(g.members[0].name, it.name); });
    if(!g){ g = { members: [] }; groups.push(g); }
    g.members.push(it);
  });
  return groups.map(function(g){ return joinItems(g.members); });
}
function joinItems(members){
  var out = Object.assign({}, members[0]);
  out._saidTimes = members.reduce(function(n, m){ return n + (m._saidTimes || 1); }, 0);
  var names = [];
  members.forEach(function(m){ (m._names || [m.name]).forEach(function(n){ if(names.indexOf(n) < 0) names.push(n); }); });
  out._names = names;
  var stated = Math.min.apply(null, members.map(function(m){ return prio(m._statedPriority != null ? m._statedPriority : m.priority); }));
  out._statedPriority = stated;
  if(members.length < 2) return out;
  out.priority = Math.max(1, stated - 1);
  var whys = [], seen = {};
  members.forEach(function(m){
    String(m.why || '').split(/;\s*/).forEach(function(w){
      w = w.trim(); var k = w.toLowerCase();
      if(w && !seen[k]){ seen[k] = 1; whys.push(w); }
    });
  });
  out.why = whys.join('; ').slice(0, 140);
  if(!out.same_as) out.same_as = (members.find(function(m){ return m.same_as; }) || {}).same_as || out.same_as;
  if(out._needsCategory){
    var sure = members.find(function(m){ return !m._needsCategory && m.category; });
    if(sure){ out.category = sure.category; out._needsCategory = false; }
  }
  if(members.some(function(m){ return m._whyFromAI; })) out._whyFromAI = !!out.why;
  return out;
}

/* A dump, ready for the sort sheet: true duplicates collapsed, and each item that
   repeats an open task marked _merge = {id, via:'ai'|'match'} (merge is the default;
   the sheet lets the person keep it separate). Several rows may point at the same
   open task: they stay separate rows, and confirm merges them once (groupMerges). */
function prepareDumpItems(items, tasks, byAlias){
  return collapseDuplicates(items, byAlias).map(function(it){
    var hit = resolveSameTask(it, tasks, byAlias);
    if(!hit) return Object.assign({}, it, { _merge: null });
    var m = { id: hit.task.id, via: hit.via };
    if(hit.via === 'ai') m.suggested = !!hit.suggested;
    return Object.assign({}, it, { _merge: m, _keepSeparate: !!hit.suggested });
  });
}

/* At confirm: [{target, item}] for every row being merged → one entry per open task,
   [{target, incoming, items}], so a task repeated by several rows is merged once with
   the sayings combined: the strongest stated priority, _saidTimes summed, every why
   and every wording kept. */
function groupMerges(entries){
  var out = [], at = {};
  (entries || []).forEach(function(e){
    if(!e || !e.target || !e.item) return;
    var id = e.target.id, g;
    if(at[id] == null){ at[id] = out.length; out.push({ target: e.target, items: [] }); }
    out[at[id]].items.push(e.item);
  });
  out.forEach(function(g){
    var whys = [], names = [];
    g.items.forEach(function(it){
      var w = typeof it.why === 'string' ? it.why.trim() : '';
      if(w && whys.indexOf(w) < 0) whys.push(w);
      (it._names || [it.name]).forEach(function(n){ if(n && names.indexOf(n) < 0) names.push(n); });
    });
    g.incoming = {
      priority: Math.min.apply(null, g.items.map(function(it){ return prio(it._statedPriority != null ? it._statedPriority : it.priority); })),
      _saidTimes: g.items.reduce(function(n, it){ return n + (it._saidTimes || 1); }, 0),
      whys: whys, names: names
    };
  });
  return out;
}

/* Notes for wordings that say something `name` does not: 'said again as: “…”'.
   Wordings with the same content words as the name, or as one already noted in
   `notes`, add nothing. Used by a merge, and by a new task that absorbed a second
   saying in the same dump, so no wording the person used is lost. */
function wordingNotes(name, wordings, notes){
  var key = function(n){ return contentWords(n).join(' '); };
  var known = {}; known[key(name)] = 1;
  (notes || []).forEach(function(n){ var m = /^said again as: “(.*)”$/.exec(n); if(m) known[key(m[1])] = 1; });
  var out = [];
  (wordings || []).forEach(function(n){
    n = typeof n === 'string' ? n.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if(!n || exactKey(n) === exactKey(name)) return;
    var k = key(n);
    if(known[k]) return;
    known[k] = 1;
    out.push('said again as: “' + n + '”');
  });
  return out;
}

/* What a merge changes on the existing task. `incoming` is the new item as said
   ({priority, why, …}); todayStr is the local 'YYYY-MM-DD'. Returns a patch for
   store.updateTask — the task itself is not touched.
   - priority: the existing task moves up one step, or to the priority just said if
     that is stronger (an incoming "urgent" is never weakened); never below 1. The
     said-loudly step a dump gives a collapsed item is not counted again here.
   - repeatCount + the number of times it was said (incoming._saidTimes, default 1;
     a task never repeated counts as said once), and a dated note
   - a Someday task comes back to today; a "not today" pause ends (notTodayUntil: null)
   - the incoming why joins the notes when it says something new
   Energy, effort, category and name stay as they were. */
function mergePatch(existing, incoming, todayStr){
  existing = existing || {}; incoming = incoming || {};
  // What was said, before any said-loudly step from collapsing the dump: one confirm
  // raises an existing task by at most one step, however many times it was said.
  var ep = prio(existing.priority), ip = prio(incoming._statedPriority != null ? incoming._statedPriority : incoming.priority, ep);
  var times = count(incoming._saidTimes, 1);
  var notes = (Array.isArray(existing.notes) ? existing.notes : []).slice();
  notes.push('came up again · ' + todayStr);
  var whys = Array.isArray(incoming.whys) ? incoming.whys : [incoming.why];
  whys.forEach(function(why){
    why = typeof why === 'string' ? why.trim().slice(0, 140) : '';
    if(!why) return;
    var key = why.toLowerCase();
    var known = [existing.why].concat(notes).some(function(x){ return typeof x === 'string' && x.trim().toLowerCase() === key; });
    if(!known) notes.push(why);
  });
  // The new wording, when it says something the task did not ("card fraud" into
  // "Call the bank about the card"): never lose what the person said.
  var said = Array.isArray(incoming.names) ? incoming.names : (incoming._names || [incoming.name]);
  notes = notes.concat(wordingNotes(existing.name, said, notes));
  var patch = {
    priority: Math.max(1, Math.min(ep - 1, ip)), // one step up, or the stronger priority just said
    repeatCount: count(existing.repeatCount, 1) + times,
    notes: notes,
    notTodayUntil: null
  };
  if(existing.status === 'someday') patch.status = 'today';
  return patch;
}

function prio(v, d){ v = Math.round(Number(v)); return (v >= 1 && v <= 5) ? v : (d || 3); }
function count(v, d){ v = Number(v); return (isFinite(v) && v >= 1) ? Math.floor(v) : d; }

export { mergePatch, findSameTask, sameTask, contentWords, likeness, isOpen, MATCH, aliasOpenTasks, resolveSameTask, OPEN_LIST_MAX, OPEN_LIST_CHARS, collapseDuplicates, prepareDumpItems, groupMerges, wordingNotes };
