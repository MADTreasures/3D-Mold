// End-to-end test of the built app in headless Chromium (phone viewport, touch).
// Usage: npm run build && node test/e2e.mjs [screenshotDir]
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import Module from 'manifold-3d';
import { writeSTL } from '../src/core/meshio.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const shots = path.resolve(process.argv[2] || 'test/shots');
const scale = Number(process.env.SHOT_SCALE || 1);
mkdirSync(shots, { recursive: true });

// Start vite directly (not through npx) so that killing the child really stops the server.
const server = spawn(process.execPath, [path.resolve('node_modules/vite/bin/vite.js'), 'preview', '--port', '4173', '--strictPort', '--host', '127.0.0.1'], { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((resolve, reject) => {
  const to = setTimeout(() => reject(new Error('preview server did not start')), 20000);
  server.stdout.on('data', (d) => { if (String(d).includes('4173')) { clearTimeout(to); resolve(); } });
  server.on('exit', (c) => reject(new Error('preview exited ' + c)));
});

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failed = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 892 }, deviceScaleFactor: scale, hasTouch: true, isMobile: true, locale: 'de-CH', acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (name) => { await page.waitForTimeout(350); await page.screenshot({ path: path.join(shots, name + '.png') }); };
  const waitResult = async () => {
    await page.waitForFunction(() => window.__mold && window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  };
  const step = (s) => console.log('• ' + s);

  await page.goto('http://127.0.0.1:4173/');
  await page.waitForSelector('#welcome .card');
  await shot('01-welcome');
  step('welcome screen');

  // --- demo model, default two-part silicone mold
  await page.tap('[data-demo="pawn"]');
  await waitResult();
  let info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), bodies: window.__mold.S.result.bodies.length, axis: window.__mold.S.params.splitAxis, tri: window.__mold.S.model.triangles }));
  assert.deepEqual(info.parts, ['boxA', 'boxB']);
  assert.equal(info.bodies, 2);
  await shot('02-model-loaded');
  step(`demo loaded: ${info.tri} triangles, seam ${info.axis}`);

  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 70; e.dispatchEvent(new Event('input')); });
  await shot('03-exploded');
  await page.tap('#seg-mode button[data-v="print"]');
  await shot('04-print-parts');
  await page.tap('#seg-mode button[data-v="assembly"]');

  // --- mold tab: switch types and makes
  await page.tap('#tabs [data-tab="mold"]');
  await shot('05-tab-mold');
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.seg button[data-v="direct"]');
  await waitResult();
  info = await page.evaluate(() => window.__mold.S.result.parts.map((p) => p.role + p.id));
  assert.deepEqual(info, ['halfA', 'halfB']);
  await shot('06-direct');
  step('direct print mold');

  // --- plaster: rigid halves get a draft angle, quantities show the mix
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.seg button[data-v="plaster"]');
  await waitResult();
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), w0: window.__mold.S.result.parts[0].printSize[0] }));
  assert.deepEqual(info.parts, ['boxA', 'boxB']);
  await page.tap('#tabs [data-tab="details"]');
  assert.ok(await page.locator('text=Entformungsschräge').count() > 0, 'draft field is offered for plaster');
  await page.tap('#tabs [data-tab="export"]');
  assert.match(await page.textContent('#live-stats'), /Wasser/);
  await shot('06b-plaster-quantities');
  await page.tap('#tabs [data-tab="mold"]');
  step('plaster mold with draft');

  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.tcard[data-type="shell"]');
  await waitResult();
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), ms: window.__mold.S.result.stats.ms }));
  assert.deepEqual(info.parts, ['jacketA', 'jacketB', 'base_masterC']);
  await shot('07-shell');
  step(`shell mold in ${info.ms} ms`);

  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.tcard[data-type="open1"]');
  await waitResult();
  await shot('08-open');
  step('open mold');

  // --- seam controls on the two-part mold
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.tcard[data-type="block2"]');
  await waitResult();
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.seg button[data-v="z"]');
  await waitResult();
  const uc = await page.evaluate(() => window.__mold.S.result.undercut.fraction);
  assert.ok(uc > 0.2, 'horizontal seam on the pawn must report undercut, got ' + uc);
  await shot('09-seam-z-undercut');
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('#btn-autoseam');
  await waitResult();
  const ax = await page.evaluate(() => window.__mold.S.params.splitAxis);
  assert.notEqual(ax, 'z');
  step('seam: manual z reports undercut, auto picks ' + ax);

  // --- printed mold in four parts: second seam, bevelled keys, every part its own colour
  const regen = async (fn) => { await page.evaluate(() => { window.__mold.S.result = null; }); await fn(); await waitResult(); };
  const toggle = (label) => page.evaluate((l) => { document.querySelector(`input[aria-label="${l}"]`).click(); }, label);
  await regen(() => page.tap('.seg button[data-v="direct"]'));
  await regen(() => page.tap('.seg button[data-v="4"]'));
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), seam2: window.__mold.S.result.seam2, band: window.__mold.S.result.band }));
  assert.deepEqual(info.parts, ['segmentA', 'segmentB', 'segmentC', 'segmentD']);
  assert.ok(info.seam2 && info.band && info.band.n >= 1);
  assert.equal(await page.locator('.seg button[data-v="z"]').count(), 0, 'no horizontal seam with four parts');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 60; e.dispatchEvent(new Event('input')); });
  await shot('09b-four-parts');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 0; e.dispatchEvent(new Event('input')); });
  await page.tap('#tabs [data-tab="export"]');
  assert.match(await page.textContent('#live-stats'), /Gummibänder/);
  assert.equal(await page.locator('#live-parts .part').count(), 4);
  await page.tap('#tabs [data-tab="mold"]');
  step('four-part printed mold: ' + info.parts.join(', '));

  // --- eight parts stand around the pouring channel like slices of a cake
  await regen(() => page.tap('.seg button[data-v="8"]'));
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), fan: window.__mold.S.result.seam2.fan, uc: window.__mold.S.result.undercut.fraction }));
  assert.deepEqual(info.parts, 'ABCDEFGH'.split('').map((c) => 'segment' + c));
  assert.equal(info.fan.rays.length, 6);
  assert.match(await page.textContent('#panel'), /Tortenstücke/);
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 55; e.dispatchEvent(new Event('input')); });
  await shot('09b2-eight-parts');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 0; e.dispatchEvent(new Event('input')); });
  await page.tap('#seg-mode button[data-v="print"]');
  await shot('09b3-eight-parts-print');
  await page.tap('#seg-mode button[data-v="assembly"]');
  // An odd number: two wedges before the first seam, three beyond it.
  await regen(() => page.tap('.seg button[data-v="5"]'));
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), fan: window.__mold.S.result.seam2.fan, notches: window.__mold.S.result.notches }));
  assert.deepEqual(info.parts, 'ABCDE'.split('').map((c) => 'segment' + c));
  assert.equal(info.fan.rays.length, 3);
  assert.ok(info.notches >= 4, 'pry notches on the seams');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 55; e.dispatchEvent(new Event('input')); });
  await shot('09b4-five-parts');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 0; e.dispatchEvent(new Event('input')); });
  await shot('09b5-five-parts-seams');
  await regen(() => page.tap('.seg button[data-v="2"]'));
  step('eight-part printed mold, undercut ' + (info.uc * 100).toFixed(1) + ' %');

  // --- rigid mold with undercuts: filling them makes it release
  await regen(() => page.tap('.seg button[data-v="z"]'));
  assert.ok(await page.evaluate(() => window.__mold.S.result.undercut.fraction) > 0.2);
  await regen(() => toggle('Hinterschnitte auffüllen'));
  info = await page.evaluate(() => ({ uc: window.__mold.S.result.undercut.fraction, w: window.__mold.S.result.warnings.map((w) => w.code) }));
  assert.equal(info.uc, 0);
  assert.ok(info.w.includes('undercut_filled') && !info.w.includes('undercut'));
  await shot('09c-undercuts-filled');
  await regen(() => toggle('Hinterschnitte auffüllen'));
  step('fill undercuts: rigid mold releases');

  // --- candle wick and the guide
  await page.tap('#tabs [data-tab="details"]');
  const v0 = await page.evaluate(() => window.__mold.S.result.parts.reduce((a, p) => a + p.volume, 0));
  await regen(() => toggle('Kanal für den Docht'));
  const v1 = await page.evaluate(() => window.__mold.S.result.parts.reduce((a, p) => a + p.volume, 0));
  assert.ok(v1 < v0 && v0 - v1 < 200, `wick channel takes a little material (${(v0 - v1).toFixed(1)} mm3)`);
  await regen(() => toggle('Kanal für den Docht'));
  await page.tap('#tabs [data-tab="mold"]');
  await page.tap('#btn-guide');
  await page.waitForSelector('#dialog .card.guide');
  assert.ok(await page.locator('#dialog .guide-body ol li').count() >= 5);
  assert.match(await page.textContent('#dialog .guide-body'), /Luftblasen/);
  await shot('09d-guide');
  await page.tap('#dialog .btn.primary');
  step('wick channel, guide');

  // --- shell mold with printed clamps
  await regen(() => page.tap('.tcard[data-type="shell"]'));
  await page.tap('#tabs [data-tab="details"]');
  await regen(() => toggle('Gedruckte Klammern'));
  info = await page.evaluate(() => window.__mold.S.result.parts.map((p) => p.role + p.id));
  assert.ok(info.includes('clampK1'), 'clamps are printed parts: ' + info);
  await page.tap('#seg-mode button[data-v="print"]');
  await shot('09e-shell-clamps-print');
  await page.tap('#seg-mode button[data-v="assembly"]');
  await regen(() => toggle('Gedruckte Klammern'));
  step('shell mold with clamps: ' + info.join(', '));

  // --- several copies and shrinkage
  await page.tap('#tabs [data-tab="mold"]');
  await regen(() => page.tap('.tcard[data-type="open1"]'));
  // The pour box carries the casting volume in ml on its floor.
  const vm = await page.evaluate(() => ({ make: window.__mold.S.params.make, n: window.__mold.S.result.volMark, ml: Math.round(window.__mold.S.model.volume / 1000) }));
  if (vm.make !== 'direct') assert.equal(vm.n, Math.max(1, vm.ml), 'casting volume on the box floor');
  await page.tap('#seg-mode button[data-v="print"]');
  await shot('09e1-open-box-volume');
  await page.tap('#seg-mode button[data-v="assembly"]');
  // The open mold with a round outside takes less material.
  const sqVol = await page.evaluate(() => window.__mold.S.result.parts.reduce((a, p) => a + p.volume, 0));
  await regen(() => page.tap('.seg button[data-v="round"]'));
  const rdVol = await page.evaluate(() => window.__mold.S.result.parts.reduce((a, p) => a + p.volume, 0));
  assert.ok(rdVol > 0 && rdVol < sqVol, `round outside: ${rdVol} < ${sqVol}`);
  await shot('09e2-open-round');
  await regen(() => page.tap('.seg button[data-v="box"]'));
  await page.tap('#tabs [data-tab="model"]');
  const one = await page.evaluate(() => ({ size: window.__mold.S.model.size, vol: window.__mold.S.model.volume }));
  await regen(() => page.evaluate(() => { window.__mold.S.copies = [3, 2]; window.__mold.applyPlacement(); }));
  info = await page.evaluate(() => ({ bodies: window.__mold.S.model.bodies, vol: window.__mold.S.model.volume }));
  assert.equal(info.bodies, 6);
  assert.ok(Math.abs(info.vol - 6 * one.vol) < one.vol * 1e-3);
  await shot('09f-six-copies');
  await regen(() => page.evaluate(() => { window.__mold.S.copies = [1, 1]; window.__mold.applyPlacement(); }));
  await regen(() => page.tap('.seg button[data-v="13"]'));
  const grown = await page.evaluate(() => window.__mold.S.model.size);
  assert.ok(Math.abs(grown[2] / one.size[2] - 1 / 0.87) < 1e-3, 'cavity is built larger for 13 % shrinkage: ' + grown[2] / one.size[2]);
  assert.match(await page.textContent('#panel'), /14[.,]9 % größer/);
  await regen(() => page.tap('.seg button[data-v="0"]'));
  await page.tap('#tabs [data-tab="mold"]');
  await regen(() => page.tap('.tcard[data-type="block2"]'));
  step('copies and shrinkage');

  // --- details tab
  await page.tap('#tabs [data-tab="details"]');
  await shot('10-tab-details');
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('.seg button[data-v="cone"]');
  await waitResult();

  // --- export tab: 3MF download
  await page.tap('#tabs [data-tab="export"]');
  await shot('11-tab-export');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.tap('#btn-save')]);
  const file = path.join(shots, dl.suggestedFilename());
  await dl.saveAs(file);
  const zip = unzipSync(new Uint8Array(readFileSync(file)));
  const model = strFromU8(zip['3D/3dmodel.model']);
  const objects = (model.match(/<object /g) || []).length, tris = (model.match(/<triangle /g) || []).length;
  assert.equal(objects, 2);
  assert.ok(tris > 1000);
  step(`3MF export ${dl.suggestedFilename()}: ${objects} objects, ${tris} triangles`);

  // --- STL zip download
  await page.tap('.seg button[data-v="stl-zip"]');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.tap('#btn-save')]);
  const file2 = path.join(shots, dl2.suggestedFilename());
  await dl2.saveAs(file2);
  const zip2 = unzipSync(new Uint8Array(readFileSync(file2)));
  const names = Object.keys(zip2);
  assert.equal(names.length, 2);
  for (const n of names) {
    const b = zip2[n]; const count = new DataView(b.buffer, b.byteOffset).getUint32(80, true);
    assert.equal(b.length, 84 + count * 50, n + ' is a valid binary STL');
  }
  step('STL zip export: ' + names.join(', '));

  // --- import a real STL file through the file input (a torus made here)
  const wasm = await Module(); wasm.setup();
  const torus = wasm.Manifold.revolve([[[14, -6], [26, -6], [26, 6], [14, 6]]], 96).getMesh();
  const stlPath = path.join(shots, 'torus.stl');
  writeFileSync(stlPath, writeSTL(torus.vertProperties, torus.numProp, torus.triVerts, 'torus'));
  await page.evaluate(() => { window.__mold.S.result = null; window.__mold.S.model = null; });
  await page.setInputFiles('#file', stlPath);
  await page.waitForFunction(() => window.__mold.S.model && window.__mold.S.fileName === 'torus.stl');
  await waitResult();
  info = await page.evaluate(() => ({ size: window.__mold.S.model.size, axis: window.__mold.S.params.splitAxis, uc: window.__mold.S.result.undercut.fraction, repair: window.__mold.S.model.info.repair }));
  assert.equal(info.repair, 'none');
  assert.equal(info.axis, 'z', 'torus lying flat needs a horizontal seam');
  assert.ok(info.uc < 0.01);
  await page.tap('#tabs [data-tab="model"]');
  await shot('12-stl-import');
  step(`STL import: ${info.size.map((v) => v.toFixed(1)).join(' x ')} mm, auto seam ${info.axis}`);

  // --- rotate + scale
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('[data-rot="x"]');
  await waitResult();
  const size2 = await page.evaluate(() => window.__mold.S.model.size);
  assert.ok(Math.abs(size2[2] - 52) < 0.5, 'rotated torus stands upright: ' + size2);
  step('rotate: ' + size2.map((v) => v.toFixed(1)).join(' x '));

  // --- lay flat brings the torus back onto its side
  await page.evaluate(() => { window.__mold.S.result = null; });
  await page.tap('#btn-layflat');
  await waitResult();
  const size3 = await page.evaluate(() => window.__mold.S.model.size);
  assert.ok(Math.abs(size3[2] - 12) < 0.5, 'torus lies flat again: ' + size3);
  step('lay flat: ' + size3.map((v) => v.toFixed(1)).join(' x '));

  // --- language switch
  await page.tap('#btn-menu');
  await shot('13-menu');
  await page.tap('#menu button:has-text("English")');
  assert.equal(await page.textContent('#tabs [data-tab="mold"]'), 'Mold');
  await page.tap('#btn-menu');
  await page.tap('#menu button:has-text("Deutsch")');
  step('language switch');

  // --- a fatal engine error must not cost the session: the model is put back on the next command
  const trap = await page.evaluate(() => window.__mold.call('selftestTrap', {}).then(() => null, (e) => e));
  assert.equal(trap.code, 'engine');
  assert.equal(trap.fatal, true);
  await page.evaluate(() => { window.__mold.S.result = null; window.__mold.runGenerate(); });
  await waitResult();
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.length, err: window.__mold.S.genError, size: window.__mold.S.model.size }));
  assert.equal(info.parts, 2);
  assert.equal(info.err, null);
  step('engine restart: model restored, mold recomputed');

  // --- the last model is offered again after a restart, placed as it was left
  await page.evaluate(() => { const m = window.__mold; m.S.result = null; m.S.scalePct = 150; m.S.rot = [1, 0, 0, 0, 0, -1, 0, 1, 0]; return m.applyPlacement(); });
  await waitResult();
  await page.waitForTimeout(400);
  await page.reload();
  await page.waitForSelector('#welcome-recent');
  await shot('13b-welcome-recent');
  await page.tap('#welcome-recent');
  await page.waitForFunction(() => window.__mold.S.model && window.__mold.S.fileName === 'torus.stl');
  await waitResult();
  info = await page.evaluate(() => ({ size: window.__mold.S.model.size, parts: window.__mold.S.result.parts.length }));
  assert.ok(Math.abs(info.size[2] - 78) < 0.5 && Math.abs(info.size[1] - 18) < 0.5, 'restored upright and scaled to 150 %: ' + info.size);
  step('last model restored after reload: ' + info.size.map((v) => v.toFixed(1)).join(' x '));

  assert.deepEqual(errors, [], 'no console errors');

  // --- Android bridge contract: chunked save must reassemble byte-exactly
  const page2 = await ctx.newPage();
  await page2.addInitScript(() => {
    const files = {};
    window.__saved = files;
    window.AndroidBridge = {
      getAppInfo: () => JSON.stringify({ versionName: '9.9.9', versionCode: 1, sdkInt: 36, restored: localStorage.getItem('__rebuilt') === '1' }),
      getPendingImport: () => '',
      saveBegin: (name, mime) => { const id = 'id' + Object.keys(files).length; files[id] = { name, mime, chunks: [], action: null }; return id; },
      saveChunk: (id, b64) => { files[id].chunks.push(b64); },
      saveEnd: (id, action) => { files[id].action = action; setTimeout(() => window.__nativeSaveResult({ id, ok: true, message: '' }), 10); },
      saveAbort: () => {}, haptic: () => {}, keepScreenOn: () => {},
    };
  });
  await page2.goto('http://127.0.0.1:4173/');
  await page2.tap('[data-demo="gem"]');
  await page2.waitForFunction(() => window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  await page2.tap('#tabs [data-tab="export"]');
  await page2.tap('#btn-share');
  await page2.waitForFunction(() => Object.values(window.__saved).some((f) => f.action));
  const savedFile = await page2.evaluate(() => { const f = Object.values(window.__saved)[0]; return { name: f.name, action: f.action, b64: f.chunks.map((c) => atob(c)).join('').length, first: atob(f.chunks[0]).slice(0, 2), chunks: f.chunks.length }; });
  assert.equal(savedFile.action, 'share');
  assert.equal(savedFile.first, 'PK');
  assert.ok(savedFile.b64 > 10000);
  step(`native bridge save: ${savedFile.name}, ${savedFile.b64} bytes in ${savedFile.chunks} chunk(s)`);

  // --- Android rebuilt the app under the user: the session comes back by itself
  const ready2 = () => page2.waitForFunction(() => window.__mold && window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  await page2.evaluate(() => { const m = window.__mold; m.S.result = null; m.S.scalePct = 120; m.S.rot = [1, 0, 0, 0, 0, -1, 0, 1, 0]; m.S.params.wall = 9; return m.applyPlacement(); });
  await ready2();
  await page2.waitForTimeout(400);
  const before = await page2.evaluate(() => ({ size: window.__mold.S.model.size, name: window.__mold.S.fileName }));
  await page2.evaluate(() => localStorage.setItem('__rebuilt', '1'));
  await page2.reload();
  await ready2();
  let back = await page2.evaluate(() => ({ size: window.__mold.S.model.size, name: window.__mold.S.fileName, scale: window.__mold.S.scalePct, wall: window.__mold.S.params.wall, welcome: document.getElementById('welcome').hidden }));
  assert.equal(back.name, before.name);
  assert.ok(back.welcome, 'no detour over the welcome page');
  assert.equal(back.scale, 120);
  assert.equal(back.wall, 9);
  assert.ok(back.size.every((v, i) => Math.abs(v - before.size[i]) < 0.01), 'placed as it was left: ' + back.size);
  // ... a file as well
  const tetra = [[0, 0, 0], [30, 0, 0], [0, 30, 0], [0, 0, 30]];
  await page2.evaluate((v) => {
    const tris = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]];
    let txt = 'solid t\n';
    for (const f of tris) { txt += 'facet normal 0 0 0\nouter loop\n'; for (const i of f) txt += `vertex ${v[i].join(' ')}\n`; txt += 'endloop\nendfacet\n'; }
    txt += 'endsolid t\n';
    window.__mold.S.result = null;
    return window.__mold.loadBlob(new Blob([txt]), 'keil.stl');
  }, tetra);
  await page2.waitForFunction(() => window.__mold.S.fileName === 'keil.stl');
  await ready2();
  await page2.waitForTimeout(600);
  await page2.reload();
  await ready2();
  back = await page2.evaluate(() => ({ name: window.__mold.S.fileName, tris: window.__mold.S.model.triangles }));
  assert.equal(back.name, 'keil.stl');
  assert.equal(back.tris, 4);
  // ... but an ordinary start begins at the welcome page
  await page2.evaluate(() => localStorage.removeItem('__rebuilt'));
  await page2.reload();
  await page2.waitForSelector('#welcome-recent');
  assert.equal(await page2.evaluate(() => !!window.__mold.S.model), false);
  assert.equal(await page2.evaluate(() => localStorage.getItem('mold3d.open.v1')), null);
  step('session restored after a rebuild: example and file, placement and settings kept');

  // --- tablet / landscape layout
  const wide = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: scale, locale: 'de-CH' });
  const p3 = await wide.newPage();
  await p3.goto('http://127.0.0.1:4173/');
  await p3.click('[data-demo="heart"]');
  await p3.waitForFunction(() => window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  await p3.click('#tabs [data-tab="mold"]');
  await p3.evaluate(() => { const e = document.getElementById('explode'); e.value = 60; e.dispatchEvent(new Event('input')); });
  await p3.waitForTimeout(400);
  await p3.screenshot({ path: path.join(shots, '14-wide.png') });
  step('wide layout');

  // --- the examples for vessels and candles come with their own settings
  await page.evaluate(() => { window.__mold.S.result = null; window.__mold.loadDemo('pot'); });
  await page.waitForFunction(() => window.__mold.S.fileName === 'Pflanztopf' && window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), uc: window.__mold.S.result.undercut.fraction, axis: window.__mold.S.params.splitAxis }));
  assert.deepEqual(info.parts, ['halfA', 'halfB', 'coreC']);
  assert.ok(info.uc < 0.01 && info.axis !== 'z');
  await page.evaluate(() => { const e = document.getElementById('explode'); e.value = 70; e.dispatchEvent(new Event('input')); });
  await shot('14b-planter-core');
  await page.evaluate(() => { window.__mold.S.result = null; window.__mold.loadDemo('candle'); });
  await page.waitForFunction(() => window.__mold.S.fileName === 'Kerze' && window.__mold.S.result && document.getElementById('status').hidden, null, { timeout: 120000 });
  info = await page.evaluate(() => ({ parts: window.__mold.S.result.parts.map((p) => p.role + p.id), wick: window.__mold.S.params.wick, core: window.__mold.S.params.core }));
  assert.deepEqual(info.parts, ['boxA', 'boxB']);
  assert.ok(info.wick && !info.core);
  await shot('14c-candle');
  step('examples: planter with core, candle with wick');

  // --- a WebView that cannot start the engine gets an explanation, not a blank screen
  const old = await browser.newContext({ viewport: { width: 412, height: 880 }, locale: 'de-CH' });
  await old.addInitScript(() => { window.Worker = function () { throw new Error('module workers are not supported'); }; });
  const p4 = await old.newPage();
  await p4.goto('http://127.0.0.1:4173/');
  await p4.waitForSelector('#boot-note', { timeout: 5000 });
  assert.match(await p4.textContent('#boot-note'), /Android System WebView/);
  await p4.screenshot({ path: path.join(shots, '15-outdated-webview.png') });
  // ... and the normal start never shows it.
  assert.equal(await page.evaluate(() => !!document.getElementById('boot-note')), false);
  step('outdated WebView note');
  console.log('E2E OK');
} catch (e) {
  failed = true;
  console.error('E2E FAILED:', e);
} finally {
  await browser.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
