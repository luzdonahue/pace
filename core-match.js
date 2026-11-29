/* ===== SAME TASK? — matching and merging repeats =====
   Pure functions only: no DOM, no store import, no clock reads (callers pass todayStr).
   Owner's rule 4: when something the person says repeats a task that is already open
   (on Today, paused with "not today", or in Someday), it is merged into that task
   instead of becoming a duplicate, and the merge adds weight. */

/* ---------- normalising ----------
   Words that carry no action or object: articles, pronouns, little linking words,
   speech filler and timing words. "I need to just call the bank today" and
   "Call the bank" are the same task. */
var STOP = {};
('a an the my mine me i im ive id you your our we us their his her it its is are am be been was were ' +
 'to for of on in at by from with about re regarding and or but so then also again ' +
 'this that these those some any all ' +
 'need needs needed have has had got gotta gonna going go must should could would can will want wanna ' +
 'just really actually still maybe please probably definitely finally try trying ' +
 'remember forget dont do does did make sure ' +
 'um uh erm like okay ok oh well yeah ' +
 'today tonight tomorrow morning afternoon evening asap soon now later week weekend this next').split(' ').forEach(function(w){ STOP[w] = 1; });

/* Light stemming, so "refills", "plants", "cleaning" and "dishes" meet their roots. */
function stem(w){
  if(w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if(w.length > 5 && /ing$/.test(w)){ w = w.slice(0, -3); return /([b-df-hj-np-tv-z])\1$/.test(w) ? w.slice(0, -1) : w; }
  if(w.length > 4 && /ed$/.test(w) && !/eed$/.test(w)){ w = w.slice(0, -2); return /([b-df-hj-np-tv-z])\1$/.test(w) ? w.slice(0, -1) : w; }
  if(w.length > 4 && /(ches|shes|xes|sses|zes)$/.test(w)) return w.slice(0, -2);
  if(w.length > 3 && /s$/.test(w) && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/* The content words of a task name, as a sorted list without repeats.
   A possessive stays marked ("mum's doctor" → mum's, doctor): the doctor is the
   one being called, so it is not the same task as "Call mum". */
function contentWords(text){
  var t = String(text == null ? '' : text).toLowerCase()
    .replace(/[\u2018\u2019\u02bc`´]/g, "'")
    .replace(/(\w)s'(?=\s|$)/g, "$1's")          // plural possessive: "parents' house" → parent's
    .replace(/'(?!s\b)/g, '')                       // other apostrophes: don't → dont
    .replace(/[^a-z0-9']+/g, ' ');
  var seen = {}, out = [];
  t.split(' ').forEach(function(w){
    if(!w) return;
    var poss = /'s$/.test(w);
    var base = poss ? w.slice(0, -2) : w.replace(/'/g, '');
    if(!base || STOP[base]) return;
    var k = stem(base) + (poss ? "'s" : '');
    if(!seen[k]){ seen[k] = 1; out.push(k); }
  });
  return out.sort();
}

/* How alike two names are: {shared, score} where score is the share of all their
   content words that both have (1 = the same words). */
function likeness(a, b){
  var A = contentWords(a), B = contentWords(b);
  if(!A.length || !B.length) return { shared: 0, score: 0 };
  var inB = {}; B.forEach(function(w){ inB[w] = 1; });
  var shared = A.filter(function(w){ return inB[w]; }).length;
  return { shared: shared, score: shared / (A.length + B.length - shared) };
}

/* Thresholds. Prefer a missed merge to a wrong one: a wrong merge hides a task the
   person said. Same words always match; otherwise at least two shared content
   words AND at most one word in four that differs ("Call the bank about the card"
   ~ "Call the bank about the card fee", but not "Call mum" ~ "Call mum's doctor"). */
var MATCH = { MIN_SHARED: 2, MIN_SCORE: 0.75 };

function isMatch(l){ return l.score === 1 || (l.shared >= MATCH.MIN_SHARED && l.score >= MATCH.MIN_SCORE); }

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
   the most recent, capped at OPEN_LIST_MAX. Returns {list:[{alias,name}], byAlias:{alias:id}}. */
var OPEN_LIST_MAX = 60;
function aliasOpenTasks(tasks, max){
  max = max || OPEN_LIST_MAX;
  var open = (Array.isArray(tasks) ? tasks : []).filter(function(t){ return isOpen(t) && t.name && t.id; });
  open.sort(function(a, b){
    var at = a.status === 'today' ? 0 : 1, bt = b.status === 'today' ? 0 : 1;
    if(at !== bt) return at - bt;
    var ca = String(a.createdAt || ''), cb = String(b.createdAt || '');
    return ca < cb ? 1 : ca > cb ? -1 : 0;
  });
  var list = [], byAlias = {};
  open.slice(0, max).forEach(function(t, i){
    var alias = 't' + (i + 1);
    list.push({ alias: alias, name: String(t.name).replace(/\s+/g, ' ').trim().slice(0, 120) });
    byAlias[alias] = t.id;
  });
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
    if(isOpen(t)) return { task: t, via: 'ai' };
    if(t) return null; // the model was sure, but that task has been finished since: keep the item as new
  }
  var m = findSameTask(item, tasks);
  return m ? { task: m, via: 'match' } : null;
}

/* ---------- one dump ----------
   Items in one dump that are the same task (the matcher says so, or the AI gave them
   the same valid same_as) become one item. Saying it twice counts as said loudly:
   the stronger priority, one step up (never below 1), with the whys combined.
   The first wording and the spoken order are kept; inputs are not changed.
   Each result carries _saidTimes (how many items it stands for). */
function collapseDuplicates(items, byAlias){
  var groups = [];
  (Array.isArray(items) ? items : []).forEach(function(it){
    if(!it || !it.name) return;
    var alias = validAlias(it.same_as, byAlias);
    var g = groups.find(function(g){
      return (alias && g.aliases[alias]) || g.members.some(function(m){ return sameTask(m.name, it.name); });
    });
    if(!g){ g = { members: [], aliases: {} }; groups.push(g); }
    g.members.push(it);
    if(alias) g.aliases[alias] = 1;
  });
  return groups.map(function(g){ return joinItems(g.members); });
}
function validAlias(sa, byAlias){
  return (typeof sa === 'string' && byAlias && Object.prototype.hasOwnProperty.call(byAlias, sa)) ? sa : null;
}
function joinItems(members){
  var out = Object.assign({}, members[0]);
  out._saidTimes = members.reduce(function(n, m){ return n + (m._saidTimes || 1); }, 0);
  if(members.length < 2) return out;
  var strongest = Math.min.apply(null, members.map(function(m){ return prio(m.priority); }));
  out.priority = Math.max(1, strongest - 1);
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

/* A dump, ready for the sort sheet: duplicates collapsed, and each item that repeats
   an open task marked _merge = {id, via:'ai'|'match'} (merge is the default; the
   sheet lets the person keep it separate). Two items that repeat the same open task
   are one item too. */
function prepareDumpItems(items, tasks, byAlias){
  var collapsed = collapseDuplicates(items, byAlias);
  var byTarget = {}, out = [];
  collapsed.forEach(function(it){
    var hit = resolveSameTask(it, tasks, byAlias);
    if(!hit){ out.push(Object.assign({}, it, { _merge: null })); return; }
    var id = hit.task.id;
    if(byTarget[id] != null){
      var first = out[byTarget[id]];
      out[byTarget[id]] = Object.assign(joinItems([first, it]), { _merge: first._merge });
      return;
    }
    byTarget[id] = out.length;
    out.push(Object.assign({}, it, { _merge: { id: id, via: hit.via } }));
  });
  return out;
}

/* What a merge changes on the existing task. `incoming` is the new item as said
   ({priority, why, …}); todayStr is the local 'YYYY-MM-DD'. Returns a patch for
   store.updateTask — the task itself is not touched.
   - priority: one step past the stronger of the two (an incoming "urgent" is never
     weakened), never below 1
   - repeatCount + 1 (a task never repeated counts as said once), and a dated note
   - a Someday task comes back to today; a "not today" pause ends (notTodayUntil: null)
   - the incoming why joins the notes when it says something new
   Energy, effort, category and name stay as they were. */
function mergePatch(existing, incoming, todayStr){
  existing = existing || {}; incoming = incoming || {};
  var ep = prio(existing.priority), ip = prio(incoming.priority, ep);
  var notes = (Array.isArray(existing.notes) ? existing.notes : []).slice();
  notes.push('came up again · ' + todayStr);
  var why = typeof incoming.why === 'string' ? incoming.why.trim().slice(0, 140) : '';
  if(why){
    var key = why.toLowerCase();
    var known = [existing.why].concat(existing.notes || []).some(function(x){ return typeof x === 'string' && x.trim().toLowerCase() === key; });
    if(!known) notes.push(why);
  }
  var patch = {
    priority: Math.max(1, Math.min(ep, ip) - 1),
    repeatCount: count(existing.repeatCount, 1) + 1,
    notes: notes,
    notTodayUntil: null
  };
  if(existing.status === 'someday') patch.status = 'today';
  return patch;
}

function prio(v, d){ v = Math.round(Number(v)); return (v >= 1 && v <= 5) ? v : (d || 3); }
function count(v, d){ v = Number(v); return (isFinite(v) && v >= 1) ? Math.floor(v) : d; }

export { mergePatch, findSameTask, sameTask, contentWords, likeness, isOpen, MATCH, aliasOpenTasks, resolveSameTask, OPEN_LIST_MAX, collapseDuplicates, prepareDumpItems };
