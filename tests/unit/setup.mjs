// Import this FIRST in unit tests: minimal browser globals so the app's pure modules load in Node.
const mem = {};
globalThis.window = globalThis.window || {};
globalThis.localStorage = globalThis.localStorage || { getItem:k=>(k in mem?mem[k]:null), setItem:(k,v)=>{mem[k]=String(v);}, removeItem:k=>{delete mem[k];} };
