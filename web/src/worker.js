// Geometry worker: owns the Manifold WASM module and the mold kernel.
import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { createKernel, MoldError } from './core/kernel.js';

let kernel = null;
let ready = null;

function init() {
  if (!ready) {
    ready = Module({ locateFile: () => wasmUrl }).then((wasm) => {
      wasm.setup();
      kernel = createKernel(wasm);
    });
  }
  return ready;
}

function transferables(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (ArrayBuffer.isView(obj)) { out.push(obj.buffer); return out; }
  if (obj instanceof ArrayBuffer) { out.push(obj); return out; }
  if (Array.isArray(obj)) { for (const v of obj) transferables(v, out); return out; }
  for (const k of Object.keys(obj)) transferables(obj[k], out);
  return out;
}

self.onmessage = async (ev) => {
  const { id, cmd, args } = ev.data;
  let last = 0;
  const progress = (stage, f) => {
    const now = Date.now();
    if (now - last < 60 && f < 1) return;
    last = now;
    self.postMessage({ id, progress: { stage, f } });
  };
  try {
    await init();
    let result;
    switch (cmd) {
      case 'init': result = { ok: true }; break;
      case 'loadFile': result = kernel.loadFile(args.buffer, args.name, progress); break;
      case 'loadDemo': result = kernel.loadMesh(kernel.demo(args.kind), args.name, progress); break;
      case 'place': result = kernel.setPlacement(args); break;
      case 'generate': result = kernel.generate(args.params, progress); break;
      case 'suggestSeam': result = kernel.suggestSeam(); break;
      case 'layFlat': result = kernel.layFlat(); break;
      case 'export': result = kernel.exportParts(args); break;
      case 'selftestTrap': throw new WebAssembly.RuntimeError('unreachable (self test)'); // exercises the recovery path
      default: throw new MoldError('unknown_command', cmd);
    }
    const tr = [...new Set(transferables(result))];
    self.postMessage({ id, ok: true, result }, tr);
  } catch (e) {
    const message = String((e && e.message) || e);
    let code, fatal = false;
    if (e instanceof MoldError) code = e.code;
    else if (e instanceof RangeError || /allocation failed|out of memory|invalid array length/i.test(message)) code = 'memory';
    else if ((typeof WebAssembly !== 'undefined' && e instanceof WebAssembly.RuntimeError) || typeof e === 'number' || /abort|unreachable|out of bounds|bad_alloc/i.test(message)) {
      // The engine itself gave up (usually: out of memory). Its state is unknown, so the next
      // command starts with a fresh one; the page loads the model again.
      code = 'engine'; fatal = true;
      kernel = null; ready = null;
    } else code = e && e.code ? 'geometry_' + e.code : 'internal';
    self.postMessage({ id, ok: false, error: { code, fatal, detail: e && e.detail, message } });
  }
};
