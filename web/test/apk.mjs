// Runs the web app exactly as it is packaged inside the APK: the files are read out of the APK
// and served at the app's own origin with the headers the Android shell sends
// (android/.../LocalContentServer.kt). The native bridge is replaced by a stand-in with the
// same contract, and the scripts the shell injects (import, back) are taken from the Kotlin source.
//
//   node test/apk.mjs [path/to/app.apk] [screenshot dir]
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import Module from 'manifold-3d';
import { writeSTL } from '../src/core/meshio.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(new URL(import.meta.url).pathname);
const apkPath = path.resolve(process.argv[2] || path.join(here, '../../dist/3D-Mold-1.1.0.apk'));
const shots = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (shots) mkdirSync(shots, { recursive: true });

const apk = unzipSync(new Uint8Array(readFileSync(apkPath)));
const ORIGIN = 'https://appassets.androidplatform.net';
const MIME = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png' };
const TEXT = new Set(['html', 'js', 'mjs', 'css', 'json', 'svg']);
const baseHeaders = (cache) => ({
  'Cache-Control': cache,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Access-Control-Allow-Origin': '*',
});

// The scripts the shell evaluates in the page.
const kotlin = readFileSync(path.join(here, '../../android/app/src/main/java/ch/madtreasures/mold3d/MainActivity.kt'), 'utf8');
function kotlinString(name) {
  const start = kotlin.indexOf('const val ' + name);
  assert.ok(start >= 0, name + ' found in MainActivity.kt');
  let out = '';
  const lines = kotlin.slice(start).split('\n').slice(1);
  for (const line of lines) {
    const m = line.match(/^\s*"((?:[^"\\]|\\.)*)"\s*(\+)?\s*$/);
    if (!m) break;
    out += m[1].replace(/\\(.)/g, '$1');
    if (!m[2]) break;
  }
  assert.ok(out.length > 10, name + ' parsed');
  return out;
}
const BACK_SCRIPT = kotlinString('BACK_SCRIPT');
const IMPORT_SCRIPT = kotlinString('IMPORT_SCRIPT');

const wasm = await Module(); wasm.setup();
const ring = wasm.Manifold.revolve([[[14, -6], [26, -6], [26, 6], [14, 6]]], 96).getMesh();
const importFile = Buffer.from(writeSTL(ring.vertProperties, ring.numProp, ring.triVerts, 'ring'));

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failed = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, locale: 'de-CH' });
  const served = [], blocked = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== ORIGIN) { blocked.push(req.url()); return route.fulfill({ status: 403, headers: baseHeaders('no-store'), contentType: 'text/plain', body: 'offline' }); }
    if (req.method() !== 'GET' && req.method() !== 'HEAD') return route.fulfill({ status: 405, headers: baseHeaders('no-store'), body: '' });
    if (url.pathname.startsWith('/__import/')) {
      if (url.pathname !== '/__import/t1') return route.fulfill({ status: 404, headers: baseHeaders('no-store'), body: '' });
      return route.fulfill({ status: 200, headers: { ...baseHeaders('no-store'), 'Content-Type': 'application/octet-stream', 'Content-Length': String(importFile.length) }, body: importFile });
    }
    let rel = url.pathname.split('/').filter(Boolean).join('/');
    if (!rel) rel = 'index.html'; else if (url.pathname.endsWith('/')) rel += '/index.html';
    const entry = apk['assets/www/' + rel];
    if (!entry) return route.fulfill({ status: 404, headers: baseHeaders('no-store'), contentType: 'text/plain', body: 'Not found: ' + url.pathname });
    const ext = rel.split('.').pop().toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    served.push(rel);
    return route.fulfill({ status: 200, headers: { ...baseHeaders('no-cache'), 'Content-Type': mime + (TEXT.has(ext) ? '; charset=utf-8' : ''), 'Content-Length': String(entry.length) }, body: Buffer.from(entry) });
  });

  await ctx.addInitScript(() => {
    // Stand-in for the Kotlin bridge, same contract.
    const files = {}; const queue = [];
    window.__saved = files; window.__queue = queue; window.__screenOn = [];
    window.AndroidBridge = {
      getAppInfo: () => JSON.stringify({ versionName: '1.1.0', versionCode: 2, sdkInt: 34, webView: 'test' }),
      getPendingImport: () => (queue.length ? JSON.stringify(queue.shift()) : ''),
      saveBegin: (name, mime) => { const id = 's' + (Object.keys(files).length + 1); files[id] = { name, mime, chunks: [], action: null }; return id; },
      saveChunk: (id, b64) => { files[id].chunks.push(b64); return true; },
      saveEnd: (id, action) => { files[id].action = action; setTimeout(() => window.__nativeSaveResult({ id, ok: true, message: action === 'share' ? 'shared' : files[id].name }), 20); },
      saveAbort: () => {}, haptic: () => {}, keepScreenOn: (on) => { window.__screenOn.push(on); },
    };
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const step = (s) => console.log('• ' + s);
  const ready = () => page.waitForFunction(() => window.__mold && window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 180000 });

  await page.goto(ORIGIN + '/');
  await page.waitForSelector('#welcome .card');
  step(`start page from the APK (${Object.keys(apk).filter((k) => k.startsWith('assets/www/')).length} bundled files)`);

  // Back with nothing open: the shell is told to leave the app.
  assert.equal(await page.evaluate(BACK_SCRIPT), 'exit');

  // A file opened from another app arrives through the import queue.
  await page.evaluate(() => { window.__queue.push({ name: 'ring.stl', url: location.origin + '/__import/t1', size: -1 }); });
  assert.equal(await page.evaluate(IMPORT_SCRIPT), true, 'import script reports delivery');
  await page.waitForFunction(() => window.__mold.S.model && window.__mold.S.fileName === 'ring.stl', null, { timeout: 60000 });
  await ready();
  let info = await page.evaluate(() => ({ size: window.__mold.S.model.size, parts: window.__mold.S.result.parts.length, axis: window.__mold.S.params.splitAxis, uc: window.__mold.S.result.undercut.fraction }));
  assert.equal(info.parts, 2);
  assert.equal(info.axis, 'z');
  assert.ok(info.uc < 0.01);
  assert.ok(served.some((f) => f.endsWith('.wasm')), 'geometry engine loaded from the APK');
  assert.ok(served.some((f) => /worker-.*\.js$/.test(f)), 'worker loaded from the APK');
  step(`import via shell script: ${info.size.map((v) => v.toFixed(1)).join(' x ')} mm, seam ${info.axis}, 2 casting boxes`);
  if (shots) await page.screenshot({ path: path.join(shots, 'apk-01-imported.png') });

  // Every mold type computes inside the packaged build.
  for (const type of ['shell', 'open1', 'block2']) {
    await page.tap('#tabs [data-tab="mold"]');
    await page.evaluate(() => { window.__mold.S.result = null; });
    await page.tap(`.tcard[data-type="${type}"]`);
    await ready();
  }
  step('shell, open and two-part molds computed');

  // Save: chunks arrive through the bridge and form a valid 3MF.
  await page.tap('#tabs [data-tab="export"]');
  await page.tap('#btn-save');
  await page.waitForFunction(() => Object.values(window.__saved).some((f) => f.action === 'save'));
  const saved = await page.evaluate(() => { const f = Object.values(window.__saved).find((x) => x.action === 'save'); return { name: f.name, mime: f.mime, chunks: f.chunks }; });
  const bytes = Buffer.concat(saved.chunks.map((c) => Buffer.from(c, 'base64')));
  const zip = unzipSync(new Uint8Array(bytes));
  const model = strFromU8(zip['3D/3dmodel.model']);
  assert.equal((model.match(/<object /g) || []).length, 2);
  assert.match(saved.name, /\.3mf$/);
  step(`save through the bridge: ${saved.name}, ${bytes.length} bytes, ${(model.match(/<triangle /g) || []).length} triangles`);

  // Share uses the same path with the other action.
  await page.tap('#btn-share');
  await page.waitForFunction(() => Object.values(window.__saved).some((f) => f.action === 'share'));
  step('share through the bridge');

  // Back closes the menu first, then leaves.
  await page.tap('#btn-menu');
  assert.equal(await page.evaluate(BACK_SCRIPT), 'handled');
  assert.equal(await page.evaluate(() => document.getElementById('menu').hidden), true);
  // With a model open the first press only warns, the second one leaves.
  assert.equal(await page.evaluate(BACK_SCRIPT), 'handled');
  assert.equal(await page.evaluate(BACK_SCRIPT), 'exit');
  // The confirmation of the save stays readable in the export tab.
  assert.match(await page.textContent('#saved-note'), /\.3mf/);
  step('back handling, lasting save confirmation');

  assert.deepEqual(blocked, [], 'the app makes no request outside its own origin');
  assert.deepEqual(errors, [], 'no console errors');
  if (shots) await page.screenshot({ path: path.join(shots, 'apk-02-export.png') });
  console.log('APK WEB LAYER OK');
} catch (e) {
  failed = true;
  console.error('APK TEST FAILED:', e);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
