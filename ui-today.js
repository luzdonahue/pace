import { store } from './core-store.js';
import { catCls, catColor, catRank, calcCapacity, fmtDate, escHtml, timeOfDay, buildBreakdownPrompt, extractJsonItems, BREAKDOWN_SCHEMA } from './core-logic.js';
import { showToast } from './ui-shell.js';
import { rankTasks, buildRankCtx, rankNote, placeInBand, inferWeights } from './core-rank.js';
import { localDateStr } from './core-dates.js';

/* ===== TODAY RENDER ===== */
/* One ranking for every screen: build ctx here, order with rankTasks (core-rank.js). */
function rankCtx(state){ return buildRankCtx(state || store.get(), localDateStr()); }
function rankedToday(state){ state = state || store.get(); return rankTasks(state.tasks, rankCtx(state)); }

/* Tile size is the task's weight: priority alone decides it, never its position. */
function tileSize(priority){
  if(priority===1) return 's-hero';
  if(priority===2) return 's-lg';
  if(priority===3) return 's-md';
  if(priority===4) return 's-sm';
  return 's-mini';
}

function renderToday(){
  var state = store.get();
  var ctx = rankCtx(state);
  var flareOn = ctx.flare;
  var todayTasks = rankTasks(state.tasks, ctx);
  var todayFocus = ctx.focusCategory;
  var fb = document.getElementById('today-flare-banner');
  if(fb) fb.classList.toggle('show', flareOn);
  var fBtn = document.getElementById('today-flare-btn');
  if(fBtn) fBtn.classList.toggle('active', flareOn);

  var dEl = document.getElementById('today-date');
  if(dEl) dEl.textContent = fmtDate();
  var dEl2 = document.getElementById('dump-date');
  if(dEl2) dEl2.textContent = fmtDate();

  var cntEl = document.getElementById('today-open-count');
  if(cntEl) cntEl.textContent = todayTasks.length+' open';

  // Today's check-in only (ctx.checkin = checkinForDay in core-rank.js). Before the
  // person has checked in today: a neutral strip, the default medium tile count from
  // settings, and one gentle invitation — never yesterday's numbers.
  var todayCI = ctx.checkin;
  var medN = (state.prefs && state.prefs.medTasks) ? state.prefs.medTasks : 3;
  var eEl = document.getElementById('strip-energy');
  var pEl = document.getElementById('strip-pain');
  var fEl = document.getElementById('strip-focus');
  var capFill = document.getElementById('strip-cap-fill');
  var capNote = document.getElementById('strip-cap-note');
  if(todayCI){
    var capInfo = calcCapacity(todayCI);
    if(eEl) eEl.textContent = todayCI.energy;
    if(pEl) pEl.textContent = todayCI.pain;
    if(fEl) fEl.textContent = todayCI.focus;
    if(capFill) capFill.style.width = capInfo.pct;
    if(capNote){
      var lbl = {high:'High',med:'Medium',low:'Low'}[capInfo.level];
      var focChip = '';
      if(todayFocus){
        var focColor = ({health:'#EF9F27',selfcare:'#D4537E',creative:'#1D9E75',work:'#378ADD',admin:'#D85A30',home:'#639922',social:'#7F77DD'})[todayFocus]||'#A89E91';
        var focLabel = ({health:'Health',selfcare:'Self-care',creative:'Creative',work:'Work',admin:'Admin',home:'Home',social:'Social'})[todayFocus]||todayFocus;
        focChip = ' <span style="display:inline-flex;align-items:center;gap:3px;background:'+focColor+'22;color:'+focColor+';border-radius:8px;padding:1px 7px;font-size:10px;font-weight:600;vertical-align:middle;"><span style="width:6px;height:6px;border-radius:50%;background:'+focColor+';display:inline-block;"></span>focus: '+focLabel+'</span>';
      }
      capNote.innerHTML = '<em>'+lbl+' capacity</em> — '+capInfo.tasks+' tasks suggested today.'+focChip;
    }
  } else {
    [eEl, pEl, fEl].forEach(function(el){ if(el) el.textContent = '–'; });
    if(capFill) capFill.style.width = '0%';
    if(capNote){
      capNote.innerHTML = 'No check-in yet today — <button type="button" id="strip-checkin-invite" style="background:none;border:none;padding:0;font:inherit;color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer;">check in</button> whenever you’re ready.';
      var inv = document.getElementById('strip-checkin-invite');
      if(inv) inv.addEventListener('click', function(){ if(window.showScreen) window.showScreen('checkin'); });
    }
  }
  // One quiet line when today's check-in is shaping the order
  var rankNoteEl = document.getElementById('strip-rank-note');
  if(rankNoteEl){
    var rn = rankNote(ctx);
    rankNoteEl.textContent = rn;
    rankNoteEl.style.display = rn ? '' : 'none';
  }

  // Late-night note
  var lateNoteEl = document.getElementById('strip-late-note');
  if(lateNoteEl){
    if(timeOfDay() === 'late'){
      lateNoteEl.textContent = 'It\'s late. Anything still here can belong to tomorrow.';
      lateNoteEl.style.display = '';
    } else {
      lateNoteEl.style.display = 'none';
    }
  }

  var canvasEl = document.getElementById('today-canvas');
  var listViewEl = document.getElementById('today-list-view');
  var emptyEl = document.getElementById('today-empty');
  var isListView = !!(state.prefs && state.prefs.todayView === 'list');

  // sync toggle button appearance
  var tvt = document.getElementById('today-view-toggle');
  if(tvt) tvt.classList.toggle('active', isListView);

  if(todayTasks.length===0){
    if(canvasEl) canvasEl.style.display='none';
    if(listViewEl) listViewEl.classList.remove('show');
    if(emptyEl){ emptyEl.style.display='flex'; }
    return;
  }
  if(emptyEl) emptyEl.style.display='none';

  if(isListView){
    if(canvasEl) canvasEl.style.display='none';
    if(listViewEl){ listViewEl.classList.add('show'); renderTodayList(todayTasks, listViewEl); }
  } else {
    if(listViewEl) listViewEl.classList.remove('show');
    if(canvasEl) canvasEl.style.display='';

    var capTasks = todayCI ? calcCapacity(todayCI).tasks : medN;
    var visible = todayTasks.slice(0, capTasks);
    var backlog = todayTasks.slice(capTasks);

    var tilesEl = document.getElementById('today-tiles');
    if(!tilesEl) return;
    tilesEl.innerHTML = '';

    visible.forEach(function(task, i){
      var sz = tileSize(task.priority);
      var div = document.createElement('div');
      div.className = 'tile '+sz+' '+catCls(task.category);
      div.dataset.taskId = task.id;
      var timerPillHtml = '';
      // The first tile keeps its own size now, so the timer button has to fit it:
      // full pill on hero/large tiles, a small round one in the corner of a medium
      // tile (its energy tag makes room), none on the smallest tiles — their timer
      // is in the drawer (10 / 25 min).
      var pillFits = (sz === 's-hero' || sz === 's-lg' || sz === 's-md');
      var compactPill = (sz === 's-md');
      if(i === 0 && pillFits){
        var timerState = window.PaceTimer ? window.PaceTimer.state() : null;
        if(timerState && timerState.taskId === task.id && timerState.running){
          var rem = timerState.remaining;
          var mm = Math.floor(rem/60); var ss = rem%60;
          var lbl = (timerState.paused?'⏸ ':'⏱ ')+mm+':'+(ss<10?'0':'')+ss;
          timerPillHtml = '<button class="tile-timer-pill tile-timer-live'+(compactPill?' compact':'')+'" data-timer-task="'+task.id+'" type="button">'+lbl+'</button>';
        } else {
          timerPillHtml = compactPill
            ? '<button class="tile-timer-pill compact" data-timer-task="'+task.id+'" type="button" aria-label="Start a 25-minute timer">&#9654;</button>'
            : '<button class="tile-timer-pill" data-timer-task="'+task.id+'" type="button">&#9654; 25 min</button>';
        }
      }
      // Smallest tiles and a medium tile carrying the timer: the name matters more than the energy tag.
      var showTag = task.energy && sz !== 's-mini' && !(timerPillHtml && compactPill);
      // Tension dot (Feature 2): quiet white dot top-right for high-punt high-priority tasks
      var tensionDotHtml = ((task.puntCount||0) >= 3 && (task.priority||5) <= 3)
        ? '<span style="position:absolute;top:6px;right:6px;width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,.6);pointer-events:none;"></span>'
        : '';
      div.innerHTML = tensionDotHtml+'<div class="ttl">'+escHtml(task.name)+'</div>'+(showTag?'<div class="pillrow"><span class="tag">'+escHtml(task.energy)+'</span></div>':'')+timerPillHtml;
      div.title = task.name;
      div.addEventListener('click', function(){ openDrawer(task.id); });
      if(timerPillHtml){
        var pill = div.querySelector('.tile-timer-pill');
        if(pill){
          pill.addEventListener('click', function(e){
            e.stopPropagation();
            if(window.PaceTimer){
              var ts = window.PaceTimer.state();
              if(ts && ts.taskId === task.id && ts.running){
                window.PaceTimer.togglePause();
                renderToday();
              } else {
                window.PaceTimer.start(task.id, task.name, 25);
                renderToday();
              }
            }
          });
        }
      }
      tilesEl.appendChild(div);
    });

    var backlogEl = document.getElementById('today-backlog');
    var backlogTilesEl = document.getElementById('today-backlog-tiles');
    var backlogCountEl = document.getElementById('today-backlog-count');
    if(backlog.length > 0 && backlogEl){
      backlogEl.style.display='block';
      backlogTilesEl.innerHTML = '';
      backlog.forEach(function(task){
        var p = Math.max(1, Math.min(5, task.priority||3));
        var col = catColor(task.category);
        var el = document.createElement('div');
        el.className = 'bk2-tile p'+p;
        el.style.background = col+'26';
        el.style.borderLeft = '3px solid '+col;
        el.dataset.taskId = task.id;
        el.title = task.name;
        var t = document.createElement('div');
        t.className='t'; t.textContent = task.name;
        el.appendChild(t);
        el.addEventListener('click', function(){ openDrawer(task.id); });
        backlogTilesEl.appendChild(el);
      });
      backlogCountEl.textContent = backlog.length+' more';
    } else if(backlogEl){
      backlogEl.style.display='none';
    }
  }
  if(typeof window.checkStaleTop === 'function') window.checkStaleTop(todayTasks.slice(0,3)); // SEAM: checkStaleTop lives in ui-checkin.js; window.checkStaleTop is set in ui-dump-sort.js INIT block
}

/* --- List view renderer --- */
var BAND_LABELS = ['urgent','high','medium','low','minimal'];
var BAND_COLORS = ['#C14343','#C17A43','#A89E91','#7A9E7E','#A89E91'];
var BAND_BG     = ['rgba(193,67,67,.07)','rgba(193,122,67,.07)','rgba(168,158,145,.07)','rgba(122,158,126,.07)','rgba(168,158,145,.07)'];

function tlPrio(t){ var p = Number(t.priority); return (p>=1 && p<=5) ? Math.round(p) : 3; }
/* The list's visual order: priority bands 1..5, each band in ranked (score) order. */
function tlVisualOrder(tasks){
  var out = [];
  for(var p=1;p<=5;p++) tasks.forEach(function(t){ if(tlPrio(t)===p) out.push(t); });
  return out;
}

function renderTodayList(tasks, container){
  container.innerHTML='';
  var visual = tlVisualOrder(tasks);
  // group by priority 1..5 (within a band, tasks keep the shared ranked order)
  for(var p=1;p<=5;p++){
    var band = p-1;
    var bandTasks = visual.filter(function(t){return tlPrio(t)===p;});
    var sec = document.createElement('div');
    sec.className='tl-band';
    sec.dataset.band = p;
    sec.style.background=BAND_BG[band];
    sec.style.borderRadius='12px';
    sec.style.padding='4px 4px 4px';
    sec.style.marginBottom='8px';
    var hd = document.createElement('div');
    hd.className='tl-band-hd';
    hd.innerHTML='<span class="tl-dot" style="background:'+BAND_COLORS[band]+'"></span>'+BAND_LABELS[band];
    sec.appendChild(hd);
    bandTasks.forEach(function(task){
      sec.appendChild(makeTLRow(task, visual));
    });
    container.appendChild(sec);
  }
}

function makeTLRow(task, visual){
  var row = document.createElement('div');
  row.className='tl-row';
  row.dataset.taskId=task.id;
  row.innerHTML=
    '<div class="tl-swatch" style="background:'+catColor(task.category)+'"></div>'+
    '<div class="tl-name">'+escHtml(task.name)+'</div>'+
    '<button class="tl-move-btn" data-dir="up" title="Move up" aria-label="Move up">&#9650;</button>'+
    '<button class="tl-move-btn" data-dir="down" title="Move down" aria-label="Move down">&#9660;</button>';

  // tap row name to open drawer (not buttons)
  row.addEventListener('click', function(e){
    if(e.target.closest('.tl-move-btn')) return;
    openDrawer(task.id);
  });

  var upBtn = row.querySelector('[data-dir="up"]');
  var dnBtn = row.querySelector('[data-dir="down"]');

  upBtn.addEventListener('click', function(e){
    e.stopPropagation();
    moveTLTask(task.id, -1, visual);
  });
  dnBtn.addEventListener('click', function(e){
    e.stopPropagation();
    moveTLTask(task.id, 1, visual);
  });

  // Whole-row drag (mousedown/touchstart pattern)
  setupTLRowDrag(row, task, visual);

  return row;
}

/* Put a task at `toIdx` of the list's visual order with `newPriority`. The shared
   ranking learns it as a manual order for TODAY inside the task's band (placeInBand in
   core-rank.js): it never moves a task's score, so the order can only change among
   tasks of the same priority, and it resets at the next local day. One save; every
   screen then shows the same order. */
function placeTLTask(taskId, toIdx, newPriority, visual){
  var state = store.get();
  var placed = placeInBand(visual, taskId, toIdx, newPriority);
  if(!placed) return;
  var today = localDateStr();
  state.tasks.forEach(function(t){
    if(t.id === taskId){ t.priority = newPriority; delete t.nudge; }
    if(Object.prototype.hasOwnProperty.call(placed.ranks, t.id)){ t.rank = placed.ranks[t.id]; t.rankDay = today; }
  });
  store.save();
  renderToday();
}

/* ▲/▼: one step. At the edge of a band the task first steps into the next band
   (its priority changes by one) and lands at that band's near end. */
function moveTLTask(taskId, dir, visual){
  var idx = visual.findIndex(function(t){return t.id===taskId;});
  if(idx < 0) return;
  var task = visual[idx];
  var p = tlPrio(task);
  var neighbor = visual[idx + dir];
  if(neighbor && tlPrio(neighbor)===p){
    placeTLTask(taskId, idx + dir, p, visual);
    return;
  }
  var np = Math.max(1, Math.min(5, p + dir));
  if(np === p) return;
  placeTLTask(taskId, idx, np, visual);
}

var _tlDragId = null;
function setupTLRowDrag(row, task, visual){
  function onStart(e){
    if(e.target.closest('.tl-move-btn')) return;
    _tlDragId = task.id;
    row.classList.add('tl-dragging');
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('touchmove', onMove, {passive:false});
    document.addEventListener('touchend', onEnd);
  }
  function onMove(e){
    if(!_tlDragId) return;
    if(e.cancelable) e.preventDefault();
  }
  function onEnd(e){
    if(!_tlDragId) return;
    row.classList.remove('tl-dragging');
    var pt = e.changedTouches ? e.changedTouches[0] : e;
    var container = document.getElementById('today-list-view');
    if(container){
      var rows = Array.from(container.querySelectorAll('.tl-row'));
      var best=-1, bestDist=Infinity;
      rows.forEach(function(r,ri){
        var rect=r.getBoundingClientRect();
        var mid=rect.top+rect.height/2;
        var d=Math.abs(pt.clientY-mid);
        if(d<bestDist){bestDist=d;best=ri;}
      });
      if(best>=0){
        var targetTask = visual[best];
        if(targetTask && targetTask.id !== task.id){
          moveTLTaskTo(task.id, targetTask.id, visual);
        }
      }
    }
    _tlDragId=null;
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onEnd);
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('touchend', onEnd);
  }
  row.addEventListener('mousedown', onStart);
  row.addEventListener('touchstart', onStart, {passive:true});
}

/* Drag: the dragged task takes the target's place (and band); the target moves one down. */
function moveTLTaskTo(dragId, targetId, visual){
  var dragTask = visual.find(function(t){return t.id===dragId;});
  var targetTask = visual.find(function(t){return t.id===targetId;});
  if(!dragTask||!targetTask) return;
  var rest = visual.filter(function(t){return t.id!==dragId;});
  var toIdx = rest.indexOf(targetTask);
  placeTLTask(dragId, toIdx, tlPrio(targetTask), visual);
}

window.renderToday = renderToday;

/* Re-render whenever Today comes back into view, so changes made elsewhere
   (category order, flare in settings, a new check-in) show in the new order. */
(function(){
  var todayScreen = document.querySelector('[data-screen="today"]');
  if(!todayScreen || typeof MutationObserver === 'undefined') return;
  var wasActive = todayScreen.classList.contains('active');
  new MutationObserver(function(){
    var isActive = todayScreen.classList.contains('active');
    if(isActive && !wasActive) renderToday();
    wasActive = isActive;
  }).observe(todayScreen, {attributes:true, attributeFilter:['class']});
})();

/* ===== DRAWER ===== */
var _openTaskId = null;

function openDrawer(taskId){
  var state = store.get();
  var task = state.tasks.find(function(t){ return t.id===taskId; });
  if(!task) return;
  _openTaskId = taskId;

  document.getElementById('dr-swatch').style.background = catColor(task.category);
  var drNameEl = document.getElementById('dr-name');
  drNameEl.textContent = task.name;
  var oldRep = document.getElementById('dr-repeat-note');
  if(oldRep) oldRep.remove();
  if((task.repeatCount||0) > 1){
    var repNote = document.createElement('div');
    repNote.id = 'dr-repeat-note';
    repNote.style.cssText = 'font-size:11px;color:#A89E91;margin-top:3px;font-style:italic;';
    repNote.textContent = 'has come up ×'+task.repeatCount;
    drNameEl.parentNode.insertBefore(repNote, drNameEl.nextSibling);
  }

  document.querySelectorAll('.prio-seg').forEach(function(s){
    s.classList.toggle('active', parseInt(s.dataset.p)===task.priority);
  });
  document.querySelectorAll('[data-energy]').forEach(function(p){
    p.classList.toggle('on', p.dataset.energy===task.energy);
  });
  document.querySelectorAll('[data-cap]').forEach(function(p){
    p.classList.toggle('on', p.dataset.cap===task.capacity);
  });
  document.querySelectorAll('[data-type]').forEach(function(p){
    p.classList.toggle('on', task.types && task.types.indexOf(p.dataset.type)>-1);
  });

  document.getElementById('dr-why').value = task.why||'';

  var notesEl = document.getElementById('dr-notes-list');
  notesEl.innerHTML = '';
  (task.notes||[]).forEach(function(n){
    var d = document.createElement('div'); d.className='note-item'; d.textContent=n;
    notesEl.appendChild(d);
  });

  document.getElementById('emo-grid-wrap').style.display='none';
  document.getElementById('resp-card-wrap').style.display='none';
  document.getElementById('emo-bar-btn').style.display='flex';
  document.getElementById('breakdown').classList.remove('open');
  document.getElementById('bd-title').textContent = task.name;

  // Tension surfacing (Feature 2): idempotent remove-then-add
  var oldTension = document.getElementById('dr-tension-note');
  if(oldTension) oldTension.remove();
  if((task.puntCount||0) >= 3 && (task.priority||5) <= 3){
    var tensionNote = document.createElement('div');
    tensionNote.id = 'dr-tension-note';
    tensionNote.style.cssText = 'background:#EDE8FF;color:#2E245A;font-size:12px;border-radius:10px;padding:10px;margin-bottom:10px;line-height:1.5;';
    var tCount = task.puntCount||0;
    tensionNote.innerHTML = 'This one has waited \xd7'+tCount+' times. That usually means it’s too big, not that you’re failing. Want to make it smaller? <button id="dr-tension-breakdown" style="background:none;border:none;color:#534AB7;font-size:12px;font-family:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px;padding:0;margin-left:2px;">break it down gently →</button>';
    // insert above the action buttons
    var actBtns = document.getElementById('dr-done');
    if(actBtns && actBtns.parentNode){
      actBtns.parentNode.insertBefore(tensionNote, actBtns);
    }
    // wire the inline button after it's in the DOM
    var tBtn = document.getElementById('dr-tension-breakdown');
    if(tBtn){
      tBtn.addEventListener('click', function(){
        var actBreak = document.getElementById('dr-breakdown-btn');
        if(actBreak) actBreak.click();
      });
    }
  }

  document.getElementById('dr-scrim').classList.add('open');
  document.getElementById('drawer').classList.add('open');
  document.getElementById('dr-scroll').scrollTop=0;
}

function closeDrawer(){
  store.flush(); // anything just typed in the drawer is saved now
  _openTaskId = null;
  var scrim = document.getElementById('dr-scrim');
  var drawer = document.getElementById('drawer');
  if(scrim) scrim.classList.remove('open');
  if(drawer) drawer.classList.remove('open');
  var bd = document.getElementById('breakdown');
  if(bd) bd.classList.remove('open');
}

document.getElementById('dr-scrim').addEventListener('click', closeDrawer);
document.getElementById('dr-close').addEventListener('click', closeDrawer);

document.querySelectorAll('.prio-seg').forEach(function(seg){
  seg.addEventListener('click', function(){
    var p = parseInt(seg.dataset.p);
    if(!_openTaskId) return;
    store.updateTask(_openTaskId, {priority:p});
    document.querySelectorAll('.prio-seg').forEach(function(s){
      s.classList.toggle('active', parseInt(s.dataset.p)===p);
    });
    renderToday();
  });
});

document.querySelectorAll('[data-energy]').forEach(function(p){
  p.addEventListener('click', function(){
    if(!_openTaskId) return;
    store.updateTask(_openTaskId, {energy:p.dataset.energy});
    store.logEvent('task_edited', {field:'energy', checkinLevel:store._checkinLevel()}); // item 4
    document.querySelectorAll('[data-energy]').forEach(function(x){ x.classList.toggle('on', x===p); });
    renderToday(); // energy type is a ranking weight: re-rank now
  });
});

document.querySelectorAll('[data-cap]').forEach(function(p){
  p.addEventListener('click', function(){
    if(!_openTaskId) return;
    store.updateTask(_openTaskId, {capacity:p.dataset.cap});
    store.logEvent('task_edited', {field:'capacity', checkinLevel:store._checkinLevel()}); // item 4
    document.querySelectorAll('[data-cap]').forEach(function(x){ x.classList.toggle('on', x===p); });
    renderToday(); // effort is a ranking weight: re-rank now
  });
});

document.querySelectorAll('[data-type]').forEach(function(p){
  p.addEventListener('click', function(){
    if(!_openTaskId) return;
    var state = store.get();
    var task = state.tasks.find(function(t){return t.id===_openTaskId;});
    if(!task) return;
    var types = task.types ? task.types.slice() : [];
    var idx = types.indexOf(p.dataset.type);
    if(idx>-1) types.splice(idx,1); else types.push(p.dataset.type);
    store.updateTask(_openTaskId, {types:types});
    store.logEvent('task_edited', {field:'types', checkinLevel:store._checkinLevel()}); // item 4
    p.classList.toggle('on');
  });
});

document.getElementById('dr-why').addEventListener('input', function(){
  if(!_openTaskId) return;
  store.updateTaskSoon(_openTaskId, {why:this.value}); // saved shortly after typing stops; flushed on blur/close
});
document.getElementById('dr-why').addEventListener('blur', function(){ store.flush(); });

document.getElementById('dr-note-input').addEventListener('keydown', function(e){
  if(e.key!=='Enter') return;
  e.preventDefault();
  var val = this.value.trim();
  if(!val||!_openTaskId) return;
  var state = store.get();
  var task = state.tasks.find(function(t){return t.id===_openTaskId;});
  if(!task) return;
  var notes = (task.notes||[]).slice(); notes.push(val);
  store.updateTask(_openTaskId, {notes:notes});
  var d = document.createElement('div'); d.className='note-item'; d.textContent=val;
  document.getElementById('dr-notes-list').appendChild(d);
  this.value='';
});

// Done action
document.getElementById('dr-done').addEventListener('click', function(){
  if(!_openTaskId) return;
  var _doneTask = store.get().tasks.find(function(t){return t.id===_openTaskId;});
  store.updateTask(_openTaskId, {status:'done', completedAt:new Date().toISOString()});
  if(_doneTask) store.logEvent('task_completed', {energy:_doneTask.energy||null, capacity:_doneTask.capacity||null, category:_doneTask.category||null, types:_doneTask.types||[], checkinLevel:store._checkinLevel()}); // item 4
  var tile = document.querySelector('[data-task-id="'+_openTaskId+'"]');
  if(tile) tile.classList.add('is-done');
  closeDrawer();
  setTimeout(function(){
    renderToday();
    showToast(timeOfDay()==='late' ? "That's done — and it still counts, even late." : "That's done. It counts.");
  }, 280);
});

// Not today action
document.getElementById('dr-not-today').addEventListener('click', function(){
  if(!_openTaskId) return;
  var state = store.get();
  var tasks = state.tasks;
  var idx = tasks.findIndex(function(t){return t.id===_openTaskId;});
  if(idx>-1){
    var task = tasks[idx];
    store.logEvent('task_not_today', {energy:task.energy||null, capacity:task.capacity||null, category:task.category||null, types:task.types||[], checkinLevel:store._checkinLevel()}); // item 4
    // Hide until tomorrow (local day) + punt tracking (Feature 1a); see store.markNotToday
    store.markNotToday(task.id);
  }
  closeDrawer();
  renderToday();
  showToast('Not today — that’s allowed. It’ll wait quietly.');
});

/* ===== EMOTION RESPONSES ===== */
var EMO_RESPONSES = {
  Dread:       {head:"Dread makes things very small.",body:"When dread shows up, it's usually protecting you from something hard. You don't have to push through it.",a1:"Acknowledge the feeling before opening the task",a2:"Go very gently — 10 minutes then stop with full permission",a3:"Not today — dread needs its own time"},
  Shame:       {head:"Shame makes everything harder.",body:"Shame whispers that you should have done this already. That voice isn't telling the truth.",a1:"Name it out loud: 'I feel shame about this'",a2:"Do just the smallest possible piece",a3:"Put it away — shame isn't a deadline"},
  Overwhelm:   {head:"Overwhelm means there's too much at once.",body:"You don't have to see the whole staircase. Just the next step.",a1:"Find one single concrete first action",a2:"5 minutes, then permission to stop",a3:"Not today — let it rest"},
  Grief:       {head:"Some tasks carry weight that isn't about the task.",body:"Medical admin and health tasks often touch real grief. The difficulty isn't laziness — it's acknowledging something painful.",a1:"Acknowledge the feeling before opening the task",a2:"Go very gently — 10 minutes then stop with full permission",a3:"Not today — grief needs its own time"},
  Resentment:  {head:"Resentment usually has a message.",body:"If this task makes you angry, that's worth noticing. You might be carrying something that isn't actually yours.",a1:"Ask: whose job is this really?",a2:"Do it for 10 minutes with full permission to stop",a3:"Not today — resentment needs space"},
  Fear:        {head:"Fear is information, not a verdict.",body:"What's the fear underneath this task? Sometimes naming it is enough to soften it.",a1:"Name the fear, even just to yourself",a2:"Tiny step only — no pressure for more",a3:"Not today — fear needs gentleness"},
  Resistance:  {head:"Resistance is your nervous system protecting you.",body:"Resistance isn't laziness. It's your system saying 'I need more before I can move.'",a1:"Ask what you need to feel safe starting",a2:"The tiniest possible start — just open it",a3:"Not today — rest is valid"},
  Complicated: {head:"Some things are just complicated.",body:"Not everything fits into a clear feeling. Complicated is allowed.",a1:"Sit with it for a moment before deciding",a2:"Small step, see how it feels",a3:"Not today — complicated deserves patience"},
  Fine:        {head:"You feel fine about this one.",body:"That's good. Some tasks are just tasks.",a1:"Open it and go",a2:"Set a timer and work until it's done",a3:"Check in again after if you need to"}
};

// Emotion bar toggle
document.getElementById('emo-bar-btn').addEventListener('click', function(){
  this.style.display='none';
  document.getElementById('emo-grid-wrap').style.display='block';
});

// Emotion selection
document.querySelectorAll('.emo-btn').forEach(function(btn){
  btn.addEventListener('click', function(){
    var emo = btn.dataset.emo;
    if(!emo) return;
    if(_openTaskId) store.updateTask(_openTaskId, {emotion:emo});
    var r = EMO_RESPONSES[emo] || EMO_RESPONSES.Fine;
    document.getElementById('resp-head').textContent = r.head;
    document.getElementById('resp-body').textContent = r.body;
    document.getElementById('resp-a1').textContent = r.a1;
    document.getElementById('resp-a2').textContent = r.a2;
    document.getElementById('resp-a3').textContent = r.a3;
    document.getElementById('emo-grid-wrap').style.display='none';
    document.getElementById('resp-card-wrap').style.display='block';
  });
});

// Resp card actions
document.getElementById('resp-not-today').addEventListener('click', function(){
  if(_openTaskId){
    var state = store.get();
    var tasks = state.tasks;
    var idx = tasks.findIndex(function(t){return t.id===_openTaskId;});
    if(idx>-1){
      var task=tasks[idx];
      store.logEvent('task_not_today', {energy:task.energy||null, capacity:task.capacity||null, category:task.category||null, types:task.types||[], checkinLevel:store._checkinLevel()}); // item 4
      // Hide until tomorrow (local day) + punt tracking (Feature 1b); see store.markNotToday
      store.markNotToday(task.id);
    }
  }
  closeDrawer();
  renderToday();
});
document.getElementById('resp-open-anyway').addEventListener('click', function(){
  document.getElementById('resp-card-wrap').style.display='none';
  document.getElementById('emo-bar-btn').style.display='flex';
});
// Action pills just close resp card and return to drawer
[document.getElementById('resp-a1'),document.getElementById('resp-a2'),document.getElementById('resp-a3')].forEach(function(btn){
  if(btn) btn.addEventListener('click', function(){
    document.getElementById('resp-card-wrap').style.display='none';
    document.getElementById('emo-bar-btn').style.display='flex';
  });
});

/* ===== BREAKDOWN ===== */
/* 2B (replace, don't stack): accepting a breakdown swaps the parent for its
   steps atomically — see store.replaceTask. Cancel/back never touches state. */
var _bdForTaskId = null; // which task the current bd-input fields were built for
var _bdSteps = 3;        // granularity: 3 gentle steps or 5 smaller ones
var _bdManualSteps = null; // the user's own pill choice (wins over the day's default)
var _bdAiSeq = 0;        // request token — a stale AI reply must never clobber newer fields

// Today's capacity level from today's check-in ('low'|'med'|'high'|null). Yesterday's
// check-in does not count, the same rule the ranking uses (before checking in: no default).
function bdDayCapacity(){
  var ci = rankCtx().checkin;
  if(!ci) return null;
  if(ci.capacity === 'low' || ci.capacity === 'med' || ci.capacity === 'high') return ci.capacity;
  try { return calcCapacity(ci).level; } catch(e){ return null; }
}
// Default granularity follows the day: a low-capacity day gets the 5 smaller steps.
function bdDefaultSteps(){
  if(_bdManualSteps) return _bdManualSteps;
  return bdDayCapacity() === 'low' ? 5 : 3;
}
function setBdPills(n){
  document.querySelectorAll('.bd-gran-btn').forEach(function(b){
    var on = Number(b.dataset.steps) === n;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function makeBdRow(n){
  var row = document.createElement('div');
  row.className = 'bd-input-row';
  row.innerHTML = '<input class="bd-input" type="text" placeholder="Step '+n+'…"><button class="bd-rm" type="button">\xd7</button>';
  row.querySelector('.bd-rm').addEventListener('click', function(){ row.remove(); });
  return row;
}

function resetBdInputs(){
  ['bd-ai-status','bd-ai-hint'].forEach(function(id){ var el=document.getElementById(id); if(el) el.remove(); });
  var wrap = document.getElementById('bd-inputs');
  wrap.innerHTML = '';
  for(var i=1;i<=_bdSteps;i++) wrap.appendChild(makeBdRow(i));
}

var BD_FAIL_MSG = {
  network: "Couldn't reach the AI — type your own steps, or try again in a bit.",
  auth:    "The AI key doesn't seem right (check Settings) — you can type your own steps.",
  busy:    'The AI is busy right now — type your own steps, or try again in a bit.',
  quota:   "Today's AI help is used up — you can type your own steps.",
  permission: "The AI didn't allow that request (check the key in Settings) — you can type your own steps.",
  billing: 'The AI account behind this key is out of credit — you can type your own steps.',
  toolong: 'That was more than the AI can take at once — you can type your own steps.',
  rejected: 'The AI service turned that request down — you can type your own steps.',
  timeout: 'The AI took too long — type your own steps, or try again on wifi.'
};

/* AI prefill for the breakdown panel. Guarded against two races:
   1. a reply for task A landing after the user switched to task B
   2. a reply for the old granularity landing after the user changed step size */
function requestBdAI(){
  if(!window.PaceAI || !window.PaceAI.available() || !_openTaskId) return;
  var state = store.get();
  var task = state.tasks.find(function(t){ return t.id===_openTaskId; });
  if(!task) return;
  var seq = ++_bdAiSeq;
  var want = _bdSteps;
  var bdInputsEl = document.getElementById('bd-inputs');
  var oldStatus = document.getElementById('bd-ai-status');
  if(oldStatus) oldStatus.remove();
  var statusEl = document.createElement('div');
  statusEl.id = 'bd-ai-status';
  statusEl.style.cssText = 'font-size:12px;color:#534AB7;font-style:italic;padding:4px 2px 8px;';
  statusEl.textContent = 'thinking of tiny steps…';
  bdInputsEl.parentNode.insertBefore(statusEl, bdInputsEl);
  window.PaceAI.request([{
    role:'user',
    content: buildBreakdownPrompt(task, want, bdDayCapacity())
  }], 1024, {schema: BREAKDOWN_SCHEMA})
  .then(function(reply){
    // Stale reply (task switched, granularity changed, or panel closed): drop it.
    if(seq !== _bdAiSeq || _openTaskId !== task.id || !document.getElementById('breakdown').classList.contains('open')) return;
    var got = extractJsonItems(reply.text, ['steps']);
    var VALID_ENERGY = {body:1,mind:1,both:1};
    var VALID_CAP = {low:1,med:1,high:1};
    var steps = [];
    got.items.forEach(function(it){
      try {
        if(steps.length >= want) return; // extras dropped
        if(!it || typeof it !== 'object' || Array.isArray(it)) return; // malformed item: drop it
        var t = String(it.title||it.name||'').trim().slice(0,200);
        if(!t) return;
        steps.push({title:t, energy: VALID_ENERGY[it.energy] ? it.energy : 'both', capacity: VALID_CAP[it.capacity] ? it.capacity : 'low'});
      } catch(itemErr){ /* one bad item never sinks the batch */ }
    });
    // A short-but-real list (e.g. 4 of 5, or the complete steps before a cut-off)
    // is still useful: show it; the user can add more. Nothing usable → manual.
    if(!steps.length) throw Object.assign(new Error('malformed'), {kind:'unusable'});
    var st2 = document.getElementById('bd-ai-status');
    if(st2) st2.remove();
    var oldHint = document.getElementById('bd-ai-hint');
    if(oldHint) oldHint.remove();
    var hintEl = document.createElement('div');
    hintEl.id = 'bd-ai-hint';
    hintEl.style.cssText = 'font-size:11.5px;color:#534AB7;padding:0 2px 8px;line-height:1.45;';
    hintEl.textContent = 'Suggestions — edit anything. These replace the big task.';
    bdInputsEl.parentNode.insertBefore(hintEl, bdInputsEl);
    // clear existing inputs and repopulate
    bdInputsEl.innerHTML = '';
    steps.forEach(function(step, si){
      var row = makeBdRow(si+1);
      var inp = row.querySelector('.bd-input');
      inp.value = step.title;
      inp.dataset.energy = step.energy;
      inp.dataset.capacity = step.capacity;
      // highlight first step (Feature 3: teal border)
      if(si === 0){
        inp.style.border = '1.4px solid #1D9E75';
      }
      bdInputsEl.appendChild(row);
    });
  })
  .catch(function(e){
    // AI failure or junk reply → manual fallback: the empty fields stay usable,
    // and for real outages we say so instead of failing silently.
    if(seq !== _bdAiSeq) return; // a newer request owns the status line now
    var st3 = document.getElementById('bd-ai-status');
    if(!st3) return;
    var msg = e && BD_FAIL_MSG[e.kind];
    if(msg){ st3.style.fontStyle = 'normal'; st3.style.color = 'var(--ink-soft)'; st3.textContent = msg; }
    else st3.remove();
  });
}

/* Granularity pills (Goblin-style step size): 3 gentle steps or 5 smaller ones.
   Switching regenerates the suggestions at the new size and is remembered as
   the user's own choice for the rest of the session. */
document.querySelectorAll('.bd-gran-btn').forEach(function(btn){
  btn.addEventListener('click', function(){
    var n = Number(btn.dataset.steps) === 5 ? 5 : 3;
    _bdManualSteps = n;
    if(n === _bdSteps) return;
    _bdSteps = n;
    setBdPills(n);
    resetBdInputs();
    requestBdAI();
  });
});

document.getElementById('dr-breakdown-btn').addEventListener('click', function(){
  document.getElementById('breakdown').classList.add('open');
  // Fresh empty fields when this is a different task than the fields were
  // built for — stale steps from another task must never be swapped in.
  if(_openTaskId !== _bdForTaskId){
    _bdForTaskId = _openTaskId;
    _bdSteps = bdDefaultSteps();
    setBdPills(_bdSteps);
    resetBdInputs();
  } else {
    // Same task re-opened: keep what the user already typed or edited.
    var hasText = false;
    document.getElementById('bd-inputs').querySelectorAll('.bd-input').forEach(function(inp){ if(inp.value.trim()) hasText = true; });
    if(hasText) return; // don't clobber their edits with a fresh AI call
  }
  requestBdAI();
});
document.getElementById('bd-back').addEventListener('click', function(){
  document.getElementById('breakdown').classList.remove('open');
});
document.getElementById('bd-add-more').addEventListener('click', function(){
  var row = document.createElement('div'); row.className='bd-input-row';
  var n = document.getElementById('bd-inputs').querySelectorAll('.bd-input').length + 1;
  row.innerHTML = '<input class="bd-input" type="text" placeholder="Step '+n+'…"><button class="bd-rm" type="button">×</button>';
  row.querySelector('.bd-rm').addEventListener('click', function(){ row.remove(); });
  document.getElementById('bd-inputs').appendChild(row);
});
// Remove initial rm buttons
document.querySelectorAll('.bd-rm').forEach(function(btn){
  btn.addEventListener('click', function(){ btn.closest('.bd-input-row').remove(); });
});
document.getElementById('bd-confirm').addEventListener('click', function(){
  if(!_openTaskId) return;
  var state = store.get();
  var parent = state.tasks.find(function(t){return t.id===_openTaskId;});
  if(!parent) return;
  var steps = [];
  document.getElementById('bd-inputs').querySelectorAll('.bd-input').forEach(function(inp){
    var v = inp.value.trim();
    if(!v) return;
    var en = inp.dataset.energy, cap = inp.dataset.capacity;
    // A step typed by hand: its own words decide body/mind when they say; otherwise it
    // is the same kind of work as the task it came from.
    if(!(en==='body'||en==='mind'||en==='both')){ var iw = inferWeights(v).energy; en = (iw==='body'||iw==='mind') ? iw : null; }
    steps.push({ title: v.slice(0,200), energy: en || '', capacity: (cap==='low'||cap==='med'||cap==='high') ? cap : 'low' });
  });
  if(steps.length < 1) return;
  var today = localDateStr();
  var prioVal = (parent.priority>=1 && parent.priority<=5) ? parent.priority : 3;
  var whyVal = (parent.why && String(parent.why).trim()) ? String(parent.why).trim().slice(0,140) : '';
  // Steps take the parent's place in the ranking: they carry its timestamp, one ms
  // apart in step order, so equal-weight steps show in the order they are done.
  var bornAt = Date.parse(parent.createdAt); if(!isFinite(bornAt)) bornAt = Date.now();
  var parentEnergy = (parent.energy==='body'||parent.energy==='mind'||parent.energy==='both') ? parent.energy : 'both';
  // One breakdown = one group: its steps keep their sequence on every screen
  // (rankTasks seats them in groupSeq order on the positions the group holds).
  var groupId = 'bd-' + Math.random().toString(36).slice(2,10);
  var children = steps.map(function(s, si){
    return {id:Math.random().toString(36).slice(2,10),name:s.title,category:parent.category,priority:prioVal,energy:s.energy||parentEnergy,capacity:s.capacity,types:[],why:whyVal,notes:['step of: '+parent.name+' · '+today],emotion:null,status:'today',createdAt:new Date(bornAt + si).toISOString(),completedAt:null,groupId:groupId,groupSeq:si};
  });
  // Atomic swap: one in-memory splice, ONE save (write-through). The parent
  // and its steps can never be persisted together.
  if(!store.replaceTask(parent.id, children)) return;
  store.logEvent('breakdown_accepted', {childCount:children.length, checkinLevel:store._checkinLevel()}); // item 4
  _bdForTaskId = null;
  document.getElementById('breakdown').classList.remove('open');
  closeDrawer();
  renderToday();
  showToast('Swapped it for '+children.length+' smaller step'+(children.length!==1?'s':'')+'.');
});


export { renderToday, openDrawer, closeDrawer, _openTaskId, rankCtx, rankedToday, tileSize };
