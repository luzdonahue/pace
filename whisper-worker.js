/* Pace — high-quality voice (Whisper) worker.
   Loaded by adapter-platform.js as a same-origin MODULE worker:
     new Worker('whisper-worker.js', {type:'module'})
   so it passes the page's `worker-src 'self'`. Runs speech-to-text off the main
   thread so the UI never freezes.

   Network it needs (see the CSP comment in index.html):
   - the transformers.js library and the ONNX runtime files from cdn.jsdelivr.net
   - the model files from huggingface.co (large files redirect to HF's storage hosts)
   The library keeps its own cache of the model (Cache Storage), so after the first
   download voice works offline. sw.js deliberately does not cache these.

   Messages in:  {type:'transcribe', audio: Float32Array (16 kHz mono)}
   Messages out: {type:'started'}                       worker is alive
                 {type:'csp', directive, blocked}       a CSP blocked something (logged on the page)
                 {type:'progress', pct}                 model download progress
                 {type:'ready'}                         model loaded
                 {type:'status', msg:'transcribing'}
                 {type:'result', text}
                 {type:'error', stage:'load'|'transcribe', msg} */

const LIB_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/transformers.min.js';
const MODEL = 'onnx-community/whisper-base.en';

let pipePromise = null;

function errText(err){ return String((err && err.message) || err || 'unknown error'); }

function getPipe(){
  if(!pipePromise){
    pipePromise = (async () => {
      // Dynamic import so a blocked or offline CDN becomes a clear 'load' error
      // instead of an opaque module-load failure of the whole worker.
      const lib = await import(LIB_URL);
      const opts = { dtype:'q8', progress_callback: (p) => {
        if(p && p.status === 'progress' && p.total){
          postMessage({type:'progress', pct: Math.round(p.loaded / p.total * 100)});
        }
      }};
      // WebAssembly only. Trying WebGPU first and falling back was tested: once the
      // WebGPU attempt fails, the runtime reports "no available backend" for the
      // WebAssembly retry too, so a device without a usable GPU could never load.
      return await lib.pipeline('automatic-speech-recognition', MODEL, {...opts, device:'wasm'});
    })();
    // A failed load must not poison later attempts: the retry starts clean.
    pipePromise.catch(() => { pipePromise = null; });
  }
  return pipePromise;
}

onmessage = async (e) => {
  const m = e.data || {};
  if(m.type !== 'transcribe') return;
  let pipe;
  try { pipe = await getPipe(); }
  catch(err){ postMessage({type:'error', stage:'load', msg: errText(err)}); return; }
  postMessage({type:'ready'});
  try {
    postMessage({type:'status', msg:'transcribing'});
    // Whisper hears 30-second windows; chunking keeps a long brain dump whole
    // instead of silently cutting it at 30 seconds.
    const result = await pipe(m.audio, { chunk_length_s: 30, stride_length_s: 5 });
    const text = Array.isArray(result) ? result.map(r => r && r.text || '').join(' ') : (result && result.text) || '';
    postMessage({type:'result', text: text.trim()});
  } catch(err){
    postMessage({type:'error', stage:'transcribe', msg: errText(err)});
  }
};

// If a content security policy blocks anything in here, say so on the page's console
// (a worker's own violations are otherwise easy to miss when debugging on a phone).
self.addEventListener('securitypolicyviolation', (e) => {
  postMessage({type:'csp', directive: e.effectiveDirective || e.violatedDirective, blocked: e.blockedURI});
});

postMessage({type:'started'});
