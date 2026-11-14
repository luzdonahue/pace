// Shared test helpers. No npm install needed: Playwright + Chromium are preinstalled globally.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.css':'text/css'};

/** Serve the app from the repo root on a free port. Returns {url, close}. */
export function serve(){
  return new Promise(res=>{
    const srv = http.createServer((req,rsp)=>{
      let p = decodeURIComponent(req.url.split('?')[0]); if(p==='/') p='/index.html';
      const f = path.join(ROOT, p);
      if(!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()){ rsp.writeHead(404); rsp.end(); return; }
      rsp.writeHead(200, {'content-type': TYPES[path.extname(f)]||'application/octet-stream'}); fs.createReadStream(f).pipe(rsp);
    });
    srv.listen(0,'127.0.0.1',()=>res({url:`http://127.0.0.1:${srv.address().port}/index.html`, close:()=>new Promise(r=>srv.close(r))}));
  });
}
export async function launch(extraArgs=[]){
  const { chromium } = require('playwright');
  return chromium.launch({ args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',...extraArgs] });
}
export function localDate(d=new Date()){ return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
/** A full, onboarded state, already on local days (dayConvention:'local').
 *  Pass overrides (tasks, checkins, prefs, ...). For the legacy-migration tests pass
 *  {legacy:true} as the second argument: the state then has no dayConvention, like
 *  data saved by the old app, and goes through migrateLegacyDays on load. */
export function makeState(over={}, {legacy=false}={}){
  const s = Object.assign({tasks:[],profile:{name:'T',intention:''},categories:['health','selfcare','creative','work','admin','home','social'],categoryParents:{},checkins:[],goals:[],wins:[],events:[],prefs:{reminders:false,flare:false,medTasks:3},onboarded:true,lastCheckinDate:localDate(),lastActiveDate:localDate(),dayConvention:'local'},over);
  if(legacy) delete s.dayConvention;
  return s;
}
export function makeTask(name, over={}){
  return Object.assign({id:Math.random().toString(36).slice(2,10),name,category:'admin',priority:3,energy:'both',capacity:'med',types:[],why:'',notes:[],emotion:null,status:'today',createdAt:new Date().toISOString(),completedAt:null},over);
}
/** Open the app with seeded localStorage (seeded once per context; survives reloads).
 *  Returns {ctx,page,errors,toasts()}. `errors` collects page errors + console errors. */
export async function openApp(browser, url, {state, ls={}, context={}}={}){
  const ctx = await browser.newContext({ viewport:{width:400,height:850}, permissions:['microphone'], ...context });
  const page = await ctx.newPage(); const errors=[];
  page.on('pageerror',e=>errors.push('pageerror: '+e.message));
  page.on('console',m=>{ if(m.type()==='error') errors.push('console: '+m.text()); });
  const seed = Object.assign({}, ls); if(state) seed['pace.state.v1'] = JSON.stringify(state);
  await page.addInitScript((seed)=>{
    if(!localStorage.getItem('__seeded')){ for(const k in seed) localStorage.setItem(k, seed[k]); localStorage.setItem('__seeded','1'); }
    window.__toasts=[]; new MutationObserver(()=>{ const t=document.getElementById('global-toast'); if(t&&t.classList.contains('is-shown')){ const x=t.textContent.trim(); if(window.__toasts.at(-1)!==x) window.__toasts.push(x); } }).observe(document,{subtree:true,attributes:true,childList:true});
  }, seed);
  await page.goto(url);
  await page.waitForFunction(()=>window.Pace && document.querySelector('[data-screen].active'), null, {timeout:8000});
  return { ctx, page, errors, toasts:()=>page.evaluate(()=>window.__toasts) };
}
/** Mock the Anthropic Messages API. handler(requestBodyJSON) -> {status?, error?:{type,message}, text?, blocks?, stop_reason?}. Returns captured bodies. */
export async function mockAnthropic(page, handler){
  const bodies=[];
  await page.route('https://api.anthropic.com/**', route=>{
    const body = route.request().postDataJSON(); bodies.push(body);
    const r = handler(body) || {}; const headers={'access-control-allow-origin':'*'};
    if(r.status && r.status!==200) return route.fulfill({status:r.status,contentType:'application/json',headers,body:JSON.stringify({type:'error',error:r.error||{type:'x',message:'mock'}})});
    route.fulfill({status:200,contentType:'application/json',headers,body:JSON.stringify({content:r.blocks||[{type:'text',text:r.text||''}],stop_reason:r.stop_reason||'end_turn'})});
  });
  return bodies;
}
export const activeScreen = page => page.evaluate(()=>document.querySelector('[data-screen].active')?.dataset.screen);
