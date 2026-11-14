/* ===== RANKING + WEIGHTS =====
   Pure functions only: no DOM, no store import, no clock reads inside (callers pass ctx).
   Every screen that orders or counts "today" tasks MUST go through rankTasks(),
   with a ctx built by buildRankCtx(), so all screens agree on one order.

   How a task is placed (lower score = earlier on screen):
     score = priority (1 urgent … 5 minimal)
           + fit adjustment, kept inside ±ADJ_CAP so a task can cross at most one
             neighbouring priority band:
               effort fit       task effort (capacity) vs today's capacity level
               energy-type fit  body/mind/both vs today's pain and focus, and the
                                standing main challenge (profile.limitFactor)
               focus bonus      today's focus category moves up
               category nudge   the user's category order, a tiny tie-breaker
           + manual nudge (task.nudge, set only when the person moves a task by hand
             in the list view; kept outside the cap because it is their own choice)
   Ties: manual rank, then oldest first (createdAt), then id — so the same tasks
   always come out in the same order.
   Tile SIZE is not decided here: it comes from priority alone (see tileSize in ui-today). */

/* All tuning in one place. Each value in plain words: */
var W = {
  PAIN_HIGH:        6,    // pain at or above this means "pain is loud today": body tasks get harder
  FOCUS_LOW:        4,    // focus at or below this means "foggy today": mind tasks get harder
  EFFORT_OVER_STEP: 0.45, // for each step a task's effort is above what today can hold, it moves down this much
  EFFORT_FITS:      0.15, // on a low or medium day, a task at or under today's level moves up this much
  ENERGY_HIT:       0.35, // the kind of task today is hard on (body when pain is loud, mind when foggy) moves down this much
  ENERGY_RELIEF:    0.15, // the other kind moves up this much, because it is the kinder choice today
  ENERGY_BOTH:      0.15, // 'both' tasks move down this much for each side that is limiting
  LIMIT_ALONE:      0.5,  // with no check-in today, the standing main challenge applies at this share of full strength
  LIMIT_REINFORCE:  0.25, // with a check-in, a limiting side that matches the main challenge counts this much extra
  FOCUS_BONUS:      0.6,  // a task in today's focus category moves up this much (unchanged from before)
  CAT_STEP:         0.04, // each place lower in the category order moves a task down this much (unchanged)
  ADJ_KNEE:         0.6,  // fit adjustments up to this size count in full (so the old focus/category values are exact)
  ADJ_CAP:          0.95, // beyond the knee they are squeezed smoothly toward this and never reach it, so a task
                          // crosses at most one priority band, and two big adjustments still keep their order
  NUDGE_MAX:        2     // a manual nudge never exceeds this either way
};

var LEVEL = { low: 0, med: 1, high: 2 };
var DEFAULT_CATS = ['health','selfcare','creative','work','admin','home','social'];

function prio(t){ var p = Number(t && t.priority); return (p >= 1 && p <= 5) ? Math.round(p) : 3; }
function round4(x){ return Math.round(x * 10000) / 10000; }
function num(v, d){ v = Number(v); return isFinite(v) ? v : d; }

/* Bound an adjustment: unchanged up to ADJ_KNEE, then eased toward (never past) ADJ_CAP. */
function squeeze(x){
  var a = Math.abs(x);
  if(a <= W.ADJ_KNEE) return x;
  var room = W.ADJ_CAP - W.ADJ_KNEE;
  return (x < 0 ? -1 : 1) * (W.ADJ_KNEE + room * Math.tanh((a - W.ADJ_KNEE) / room));
}

/* Today's capacity level from a check-in — the same formula as calcCapacity in core-logic. */
function dayLevel(ci){
  if(!ci) return null;
  if(ci.energy == null && ci.focus == null && ci.pain == null) return LEVEL[ci.capacity] != null ? ci.capacity : null;
  var avg = (num(ci.energy, 5) + num(ci.focus, 5) + (10 - num(ci.pain, 5))) / 3;
  return avg >= 7 ? 'high' : avg >= 4 ? 'med' : 'low';
}

/* The check-in that counts for ranking: only one dated today. */
function todaysCheckin(ctx){
  var ci = ctx && ctx.checkin;
  if(!ci) return null;
  if(ctx.todayStr && ci.date && ci.date !== ctx.todayStr) return null;
  return ci;
}

/* Which sides are limiting today, and how strongly (0 = not at all, 1 = full strength). */
function limits(ctx){
  var ci = todaysCheckin(ctx);
  var lf = ctx && ctx.limitFactor;
  var lfBody = lf === 'body' || lf === 'both';
  var lfMind = lf === 'mind' || lf === 'both';
  var body = 0, mind = 0;
  if(ci){
    if(num(ci.pain, 0) >= W.PAIN_HIGH)  body = 1 + (lfBody ? W.LIMIT_REINFORCE : 0);
    if(num(ci.focus, 10) <= W.FOCUS_LOW) mind = 1 + (lfMind ? W.LIMIT_REINFORCE : 0);
  } else {
    if(lfBody) body = W.LIMIT_ALONE;
    if(lfMind) mind = W.LIMIT_ALONE;
  }
  return { body: body, mind: mind };
}

/* Score one task. Returns {score, parts:{priority, effort, energy, focus, category, adjust, capped, nudge}}. */
function scoreTask(task, ctx){
  ctx = ctx || {};
  var p = prio(task);
  var ci = todaysCheckin(ctx);

  // Effort fit
  var effort = 0;
  var lvl = dayLevel(ci);
  if(lvl){
    var tl = LEVEL[task && task.capacity]; if(tl == null) tl = LEVEL.med;
    var gap = tl - LEVEL[lvl];
    if(gap > 0) effort = W.EFFORT_OVER_STEP * gap;
    else if(lvl !== 'high') effort = -W.EFFORT_FITS;
  }

  // Energy-type fit
  var lim = limits(ctx);
  var en = task && task.energy; if(en !== 'body' && en !== 'mind') en = 'both';
  var energy = 0;
  if(en === 'body') energy = lim.body * W.ENERGY_HIT - lim.mind * W.ENERGY_RELIEF;
  else if(en === 'mind') energy = lim.mind * W.ENERGY_HIT - lim.body * W.ENERGY_RELIEF;
  else energy = (lim.body + lim.mind) * W.ENERGY_BOTH;

  // Focus category + category order
  var focus = (ctx.focusCategory && task && task.category === ctx.focusCategory) ? -W.FOCUS_BONUS : 0;
  var cats = ctx.categories || DEFAULT_CATS;
  var ci2 = cats.indexOf(task && task.category);
  var category = W.CAT_STEP * (ci2 >= 0 ? ci2 : cats.length);

  var raw = effort + energy + focus + category;
  var adjust = squeeze(raw);
  var nudge = Math.max(-W.NUDGE_MAX, Math.min(W.NUDGE_MAX, num(task && task.nudge, 0)));
  return {
    score: round4(p + adjust + nudge),
    parts: { priority: p, effort: round4(effort), energy: round4(energy), focus: round4(focus),
             category: round4(category), adjust: round4(adjust), capped: adjust !== raw, nudge: round4(nudge) }
  };
}

/* Deterministic comparison of two scored entries {task, score}. */
function compareScored(a, b){
  if(a.score !== b.score) return a.score - b.score;
  var ra = num(a.task.rank, 0), rb = num(b.task.rank, 0);
  if(ra !== rb) return ra - rb;
  var ca = String(a.task.createdAt || ''), cb = String(b.task.createdAt || '');
  if(ca !== cb) return ca < cb ? -1 : 1;
  var ia = String(a.task.id || ''), ib = String(b.task.id || '');
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/* Infer weights for a freshly captured task from its text alone (no AI).
   Returns {priority:1-5, energy:'body'|'mind'|'both', capacity:'low'|'med'|'high'}. */
var RX = {
  urgent:  /\b(urgent(ly)?|asap|a\.s\.a\.p|emergency|immediately|right away|right now|overdue|past due|final notice|critical)\b/,
  soon:    /\b(today|tonight|tomorrow|this morning|this afternoon|this evening|deadline|due|by (mon|tues|wednes|thurs|fri|satur|sun)day|by the \d+|before (mon|tues|wednes|thurs|fri|satur|sun)day|really need|must|have to|need to make sure|important|don'?t forget|can'?t forget)\b/,
  later:   /\b(someday|some day|eventually|whenever|no rush|not urgent|at some point|one day|low priority|if i have time|when i get a chance|would be nice|no hurry|sometime)\b/,
  body:    /\b(clean|cleaning|laundry|dishes|wash|vacuum|mop|sweep|tidy|declutter|garden|gardening|water the|weed|mow|walk|run|exercise|stretch|yoga|gym|shower|bath|cook|cooking|bake|groceries|grocery|shop|shopping|errand|errands|pick up|drop off|carry|lift|move the|drive|post office|take out|trash|bins|repair|fix the|paint the|change the sheets|make the bed)\b/,
  mind:    /\b(email|e-mail|write|read|reply|respond|text|message|plan|research|budget|tax|taxes|form|forms|fill out|password|passwords|spreadsheet|review|decide|study|report|invoice|bill|bills|pay|book|schedule|calendar|apply|application|update|call|phone|ring|look up|figure out|learn|draft|edit|proposal|audit|bank|account)\b/,
  big:     /\b(deep clean|whole|entire|all the|everything|project|taxes|tax return|move house|moving|renovate|overhaul|declutter|organi[sz]e|sort out|audit|finish the|thesis|report|proposal|application|spring clean|garage|attic)\b/,
  small:   /\b(quick|quickly|just|tiny|small|text|reply|call|refill|water the|take (my )?(meds|medication|pills)|pay the|book|order|check|send|confirm|cancel|rsvp|sign|5 ?min(ute)?s?|five minutes)\b/
};
function inferWeights(text){
  var t = ' ' + String(text || '').toLowerCase().replace(/[’']/g, "'") + ' ';
  var priority = 3;
  if(RX.urgent.test(t)) priority = 1;
  else if(RX.soon.test(t)) priority = 2;
  else if(RX.later.test(t)){
    var hits = t.match(new RegExp(RX.later.source, 'g')) || [];
    priority = (hits.length >= 2 || /\bmaybe\b/.test(t)) ? 5 : 4;
  }
  var b = RX.body.test(t), m = RX.mind.test(t);
  var energy = (b && !m) ? 'body' : (m && !b) ? 'mind' : 'both';
  var capacity = RX.big.test(t) ? 'high' : RX.small.test(t) ? 'low' : 'med';
  return { priority: priority, energy: energy, capacity: capacity };
}

/* Is this task on today's plate? (status 'today' and not snoozed past todayStr) */
function isOnPlate(task, todayStr){
  if(!task || task.status !== 'today') return false;
  if(task.notTodayUntil && todayStr && task.notTodayUntil > todayStr) return false;
  return true;
}

/* Order tasks for display. ctx = {todayStr, checkin|null, categories[], limitFactor|null,
   focusCategory|null, flare:boolean}. Returns a NEW array of the on-plate tasks, best-first. */
function rankTasks(tasks, ctx){
  ctx = ctx || {};
  return (tasks || []).filter(function(t){
    if(!isOnPlate(t, ctx.todayStr)) return false;
    if(ctx.flare && prio(t) > 2) return false;
    return true;
  }).map(function(t){ return { task: t, score: scoreTask(t, ctx).score }; })
    .sort(compareScored)
    .map(function(e){ return e.task; });
}

/* The one place a ranking ctx is assembled from app state. todayStr = localDateStr(). */
function buildRankCtx(state, todayStr){
  state = state || {};
  var cis = Array.isArray(state.checkins) ? state.checkins : [];
  var ci = null;
  for(var i = cis.length - 1; i >= 0; i--){ if(cis[i] && cis[i].date === todayStr){ ci = cis[i]; break; } }
  var lf = state.profile && state.profile.limitFactor;
  return {
    todayStr: todayStr,
    checkin: ci,
    categories: Array.isArray(state.categories) && state.categories.length ? state.categories : DEFAULT_CATS,
    limitFactor: (lf === 'body' || lf === 'mind' || lf === 'both') ? lf : null,
    focusCategory: (ci && ci.focusCategory) || null,
    flare: !!(state.prefs && state.prefs.flare)
  };
}

/* One short line for the Today strip when today's check-in is shaping the order; '' otherwise. */
function rankNote(ctx){
  var ci = todaysCheckin(ctx);
  if(!ci) return '';
  var lvl = dayLevel(ci);
  if(lvl === 'low') return 'Low-energy day — lighter things first.';
  if(num(ci.pain, 0) >= W.PAIN_HIGH) return 'Pain is loud today — things that are easy on your body come first.';
  if(num(ci.focus, 10) <= W.FOCUS_LOW) return 'Foggy day — simpler, hands-on things come first.';
  if(lvl === 'med') return 'Middle-energy day — the big things can wait their turn.';
  return '';
}

/* The nudge that places `task` (at `priority`) between `above` and `below` in the current
   order — used by the list view's manual moves. Either neighbour may be null. Pass only
   neighbours from the same priority band. When both neighbours share one score the task
   shares it too, and the manual rank (which the caller renumbers) decides. */
function nudgeBetween(task, priority, above, below, ctx){
  var base = scoreTask(Object.assign({}, task, { priority: priority, nudge: 0 }), ctx).score;
  var sa = above ? scoreTask(above, ctx).score : null;
  var sb = below ? scoreTask(below, ctx).score : null;
  var target;
  if(sa != null && sb != null) target = (sa + sb) / 2;
  else if(sa != null) target = sa + 0.05;
  else if(sb != null) target = sb - 0.05;
  else return 0;
  return round4(Math.max(-W.NUDGE_MAX, Math.min(W.NUDGE_MAX, target - base)));
}

export { inferWeights, isOnPlate, rankTasks, scoreTask, buildRankCtx, rankNote, dayLevel, nudgeBetween, W as RANK_WEIGHTS };
