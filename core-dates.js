/* ===== LOCAL DATES =====
   One source of truth for "what day is it". Pace days are the USER'S LOCAL
   calendar days. Never derive a day from toISOString() (that is UTC and rolls
   over mid-afternoon in the Americas). */
function localDateStr(d){
  d = d || new Date();
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
/* Local calendar day of a stored ISO timestamp (e.g. task.completedAt). */
function localDayOfISO(iso){
  if(!iso) return '';
  var d = new Date(iso);
  return isNaN(d.getTime()) ? '' : localDateStr(d);
}
export { localDateStr, localDayOfISO };
