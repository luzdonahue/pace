/* ===== SAME TASK? — matching and merging repeats =====
   Pure functions only: no DOM, no store import, no clock reads (callers pass todayStr).
   Owner's rule 4: when something the person says repeats a task that is already open
   (on Today, paused with "not today", or in Someday), it is merged into that task
   instead of becoming a duplicate, and the merge adds weight. */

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

export { mergePatch };
