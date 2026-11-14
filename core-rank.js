/* ===== RANKING + WEIGHTS (contract stub — implemented by the ranking agent) =====
   Pure functions only: no DOM, no store import, no Date.now() inside (callers pass ctx).
   Every screen that orders or counts "today" tasks MUST go through rankTasks(). */

/* Infer weights for a freshly captured task from its text alone (no AI).
   Returns {priority:1-5, energy:'body'|'mind'|'both', capacity:'low'|'med'|'high'}. */
function inferWeights(text){
  return { priority: 3, energy: 'both', capacity: 'med' };
}

/* Is this task on today's plate? (status 'today' and not snoozed past todayStr) */
function isOnPlate(task, todayStr){
  if(!task || task.status !== 'today') return false;
  if(task.notTodayUntil && todayStr && task.notTodayUntil > todayStr) return false;
  return true;
}

/* Order tasks for display. ctx = {todayStr, checkin|null, categories[], limitFactor|null, flare:boolean}.
   Returns a NEW array of the on-plate tasks, best-first. */
function rankTasks(tasks, ctx){
  ctx = ctx || {};
  return (tasks || []).filter(function(t){ return isOnPlate(t, ctx.todayStr); })
    .slice().sort(function(a,b){ return (a.priority||3) - (b.priority||3); });
}

export { inferWeights, isOnPlate, rankTasks };
