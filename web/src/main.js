import './style.css';
import { Viewer } from './viewer.js';
import { t, num, initLang, setLang, getLang } from './i18n.js';
import { saveFile, onNativeImport, setBackHandler, haptic, keepScreenOn, appInfo, isNative } from './native.js';
import { DEFAULT_PARAMS } from './core/params.js';
import { rememberModel, lastModel, forgetModel } from './store.js';
import { guide } from './guide.js';

const APP_VERSION = '1.4.0';
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') el.style.cssText = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
function mul3(a, b) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
}
const ROT90 = {
  x: [1, 0, 0, 0, 0, -1, 0, 1, 0],
  y: [0, 0, 1, 0, 1, 0, -1, 0, 0],
  z: [0, -1, 0, 1, 0, 0, 0, 0, 1],
};
const DEMOS = ['pawn', 'heart', 'gem', 'pot', 'candle'];
const UNITS = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const CSS_COLORS = { model: '#ff8a3d', A: '#5aa9e6', B: '#6fd3a8', C: '#b9a6f5', D: '#f2a65a', E: '#e86a8a', F: '#5ad1d8', G: '#c9d65a', H: '#a08cf0', I: '#d9a05a', M: '#ff8a3d', S: '#ff8fc0', cast: '#ff8fc0', K1: '#e8c95a', K2: '#e8c95a' };

// ------------------------------------------------------------------ state
const LS_KEY = 'mold3d.settings.v1';
function loadSettings() { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (e) { return {}; } }
const saved = loadSettings();
const S = {
  model: null, result: null, genError: null, tab: 'model', fileName: '',
  params: { ...DEFAULT_PARAMS, ...(saved.params || {}) },
  unit: 'mm', scalePct: 100, rot: I3.slice(), rotStep: 90,
  copies: [1, 1], copyGap: saved.copyGap > 0 ? saved.copyGap : 8, shrink: saved.shrink >= 0 && saved.shrink <= 30 ? saved.shrink : 0,
  view: { mode: 'assembly', explode: 0, section: false, undercut: false },
  bed: Array.isArray(saved.bed) && saved.bed.length === 3 ? saved.bed : [220, 220, 250],
  exp: { format: saved.format === 'stl-zip' ? 'stl-zip' : '3mf', printOrient: saved.printOrient !== false },
  dens: { silicone: 1.15, plaster: 1.7, filament: 1.24, ...(saved.dens || {}) },
  mix: /^\d+:\d+$/.test(saved.mix || '') ? saved.mix : '1:1',
  seamChosen: false, needFit: true,
};
function persist() {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ params: S.params, bed: S.bed, format: S.exp.format, printOrient: S.exp.printOrient, dens: S.dens, mix: S.mix,
    copyGap: S.copyGap, shrink: S.shrink,
    place: { name: S.fileName, demo: S.source && S.source.demo || null, unit: S.unit, scalePct: S.scalePct, rot: S.rot, seamChosen: S.seamChosen, copies: S.copies } })); } catch (e) { /* private mode */ }
}

// Which model is open, so the session can be picked up when Android rebuilds the app under the user.
const OPEN_KEY = 'mold3d.open.v1';
function markOpen(o) { try { if (o) localStorage.setItem(OPEN_KEY, JSON.stringify(o)); else localStorage.removeItem(OPEN_KEY); } catch (e) { /* private mode */ } }
function openMark() { try { return JSON.parse(localStorage.getItem(OPEN_KEY) || 'null'); } catch (e) { return null; } }

// ------------------------------------------------------------------ worker
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let seq = 0;
const calls = new Map();
worker.onmessage = (e) => {
  const m = e.data;
  const c = calls.get(m.id);
  if (!c) return;
  if (m.progress) { if (c.onProgress) c.onProgress(m.progress); return; }
  calls.delete(m.id);
  if (m.ok) c.resolve(m.result); else { if (m.error && m.error.fatal) engineLost = true; c.reject(m.error); }
};
worker.onerror = (e) => {
  engineLost = true;
  for (const c of calls.values()) c.reject({ code: 'engine', fatal: true, message: e.message || 'worker' });
  calls.clear();
};
// After a fatal engine error the worker starts over with an empty engine. The model is put
// back before the next command, so one failed computation does not cost the whole session.
let engineLost = false;
function rawCall(cmd, args, transfer = [], onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    calls.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, cmd, args }, transfer);
  });
}
async function call(cmd, args, transfer = [], onProgress) {
  if (cmd === 'loadFile' || cmd === 'loadDemo') {
    const r = await rawCall(cmd, args, transfer, onProgress);
    engineLost = false;
    return r;
  }
  if (engineLost && cmd !== 'init' && S.model) {
    const src = S.source;
    try {
      if (!src) throw { code: 'engine', fatal: true };
      if (src.demo) await rawCall('loadDemo', { kind: src.demo, name: src.name });
      else { const buffer = await src.blob.arrayBuffer(); await rawCall('loadFile', { buffer, name: src.name }, [buffer]); }
      engineLost = false;
      if (cmd !== 'place') await rawCall('place', placeArgs());
    } catch (err) {
      backToWelcome();
      throw err && err.code ? err : { code: 'engine', fatal: true };
    }
  }
  return rawCall(cmd, args, transfer, onProgress);
}

// ------------------------------------------------------------------ status / toasts
let busyCount = 0;
function setStatus(text, f) {
  $('status').hidden = false;
  $('status-text').textContent = text;
  $('status-bar').style.width = f === undefined ? '0%' : Math.round(clamp(f, 0, 1) * 100) + '%';
}
function begin(text) { if (busyCount++ === 0) keepScreenOn(true); setStatus(text); }
function end() { if (--busyCount <= 0) { busyCount = 0; $('status').hidden = true; keepScreenOn(false); } }
function toast(msg, kind = '', ms = 4200) {
  const el = h('div', { class: 'toast ' + kind }, msg);
  $('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}
function errorText(err) {
  const code = err && err.code ? err.code : 'internal';
  const key = 'e_' + code;
  const s = t(key);
  if (s !== key) return s;
  return t('e_internal', { msg: (err && (err.message || err.code)) || String(err) });
}
function toastError(err) { haptic('error'); toast(errorText(err), 'err', 6000); }

// ------------------------------------------------------------------ viewer
let viewer;
try {
  viewer = new Viewer($('view'));
} catch (err) {
  // No WebGL on this device: molds can still be computed and exported, just not shown.
  const hidden = new Set();
  viewer = new Proxy({ hidden, isHidden: (k) => hidden.has(k) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  setTimeout(() => toast(t('no_webgl'), 'err', 9000), 300);
}
viewer.setBed(S.bed);
function relayout() {
  viewer.resize();
  const cv = $('view').getBoundingClientRect();
  const top = $('viewtop').hidden ? 56 : $('viewtop').getBoundingClientRect().bottom - cv.top + 6;
  const tools = $('viewtools');
  const bottom = tools.hidden ? 0 : Math.max(0, cv.bottom - tools.getBoundingClientRect().top + 6);
  viewer.setPadding(top, bottom);
}
window.addEventListener('resize', relayout);
if (window.visualViewport) window.visualViewport.addEventListener('resize', relayout);
new ResizeObserver(relayout).observe($('view'));

// ------------------------------------------------------------------ model loading
/** Loads a model file. `source` is kept so the model can be restored (engine restart, next app start). */
async function loadBlob(blob, name, opt = {}) {
  if (blob.size > 700 * 1024 * 1024) { toastError({ code: 'too_large' }); return; }
  begin(t('loading'));
  try {
    const buffer = await blob.arrayBuffer();
    const st = await call('loadFile', { buffer, name }, [buffer], (p) => setStatus(t('loading') + ' · ' + t('stage_' + p.stage), p.f));
    S.source = { blob, name };
    const pl = opt.restored ? loadSettings().place : null;
    onModelLoaded(st, name, pl && pl.name === name ? pl : null);
    markOpen({ file: name });
    if (!opt.restored) rememberModel(name, blob).then(() => { S.last = null; });
  } catch (err) {
    toastError(err);
    if (opt.restored) { forgetModel(); S.last = null; renderWelcome(); }
    if (err && err.fatal) backToWelcome();
  } finally { end(); }
}
function loadBuffer(buffer, name) { return loadBlob(new Blob([buffer]), name); }
async function loadDemo(kind, opt = {}) {
  begin(t('loading'));
  try {
    const name = t('demo_' + kind);
    const st = await call('loadDemo', { kind, name });
    S.source = { demo: kind, name };
    if (opt.restored) {
      // Picked up again: settings and placement stay the way they were left.
      const pl = loadSettings().place;
      onModelLoaded(st, name, pl && pl.demo === kind ? pl : null);
    } else {
      // The examples show what they are meant for.
      S.params.core = kind === 'pot'; S.params.wick = kind === 'candle';
      if (kind === 'pot') Object.assign(S.params, { type: 'block2', make: 'direct', parts: 2 });
      if (kind === 'candle') Object.assign(S.params, { type: 'block2', make: 'silicone' });
      onModelLoaded(st, name);
    }
    markOpen({ demo: kind });
  } catch (err) { toastError(err); } finally { end(); }
}
function backToWelcome() {
  S.model = null; S.result = null; S.genError = null; S.source = null;
  markOpen(null);
  viewer.setResult(null); viewer.setModel(null);
  $('welcome').hidden = false; $('sheet').hidden = true; $('viewtools').hidden = true; $('viewtop').hidden = true;
  $('app').classList.add('nosheet');
  lastModel().then((l) => { S.last = l; renderWelcome(); });
  renderAll();
}
function onModelLoaded(st, name, pl) {
  S.model = st; S.fileName = name; S.result = null; S.genError = null; S.savedAs = null;
  S.unit = 'mm'; S.scalePct = 100; S.rot = I3.slice(); S.seamChosen = false; S.needFit = true; S.copies = [1, 1];
  // A model restored from the last session comes back the way it was left.
  const restore = pl && UNITS[pl.unit] && Array.isArray(pl.rot) && pl.rot.length === 9 && pl.rot.every(Number.isFinite);
  if (restore) { S.unit = pl.unit; S.scalePct = clamp(+pl.scalePct || 100, 1, 10000); S.rot = pl.rot.slice(); S.seamChosen = !!pl.seamChosen;  if (Array.isArray(pl.copies) && pl.copies.length === 2) S.copies = pl.copies.map((v) => clamp(Math.round(+v) || 1, 1, 8)); }
  S.view.explode = 0; $('explode').value = 0; viewer.setExplode(0);
  viewer.hidden.clear();
  viewer.setResult(null);
  viewer.setModel(st.mesh);
  viewer.fit();
  $('welcome').hidden = true;
  $('sheet').hidden = false;
  $('viewtools').hidden = false;
  $('viewtop').hidden = false;
  $('app').classList.remove('nosheet');
  relayout();
  renderAll();
  haptic('success');
  if (restore) applyPlacement(); else autoSeam(true).then(() => scheduleGenerate(0));
}
/** Shrinkage of the casting material: the cavity is made larger so that the dried piece has the model's size. */
function shrinkFactor() { return 1 / (1 - clamp(S.shrink, 0, 30) / 100); }
function placeArgs() {
  return { matrix: S.rot, scale: UNITS[S.unit] * S.scalePct / 100 * shrinkFactor(), copies: S.copies.slice(), gap: S.copyGap };
}
/** Rotation about one axis by any angle (row-major 3x3). */
function rotAbout(axis, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), n = Math.sin(a);
  if (axis === 'x') return [1, 0, 0, 0, c, -n, 0, n, c];
  if (axis === 'y') return [c, 0, n, 0, 1, 0, -n, 0, c];
  return [c, -n, 0, n, c, 0, 0, 0, 1];
}
async function applyPlacement() {
  if (!S.model) return;
  begin(t('computing'));
  try {
    const st = await call('place', placeArgs());
    S.model = st; S.needFit = true;
    viewer.setResult(null);
    viewer.setModel(st.mesh);
    if (S.tab === 'model') renderPanel();
    if (!S.seamChosen) await autoSeam(true);
    scheduleGenerate(0);
  } catch (err) { toastError(err); } finally { end(); }
}
async function layFlat() {
  if (!S.model) return;
  try {
    const r = await call('layFlat', {});
    if (!r.changed) { toast(t('lay_flat_done')); return; }
    S.rot = r.matrix; S.seamChosen = false; haptic('tick');
    await applyPlacement();
  } catch (err) { toastError(err); }
}
async function autoSeam(silent) {
  if (!S.model) return;
  try {
    const r = await call('suggestSeam', {});
    let best = r.best;
    const upright = S.params.type === 'shell' || (S.params.type === 'block2' && S.params.make === 'direct' && (S.params.parts > 2 || S.params.core));
    if (upright && best === 'z') best = (r.options.find((o) => o.axis !== 'z') || { axis: 'x' }).axis;
    const opt = r.options.find((o) => o.axis === best);
    S.params.splitAxis = best;
    S.params.splitPos = opt ? opt.splitPos : 0;
    if (!silent) { S.seamChosen = true; renderPanel(); scheduleGenerate(0); }
  } catch (err) { if (!silent) toastError(err); }
}

// ------------------------------------------------------------------ generation
let genTimer = null, genRunning = false, genQueued = false;
function scheduleGenerate(delay = 260) {
  persist();
  clearTimeout(genTimer);
  genTimer = setTimeout(runGenerate, delay);
}
async function runGenerate() {
  if (!S.model) return;
  if (genRunning) { genQueued = true; return; }
  genRunning = true;
  begin(t('computing'));
  try {
    const params = { ...S.params, bed: S.bed };
    if (params.type === 'shell' && params.splitAxis === 'z') params.splitAxis = 'x';
    const r = await call('generate', { params }, [], (p) => setStatus(t('computing') + ' · ' + t('stage_' + p.stage), p.f));
    S.result = r; S.genError = null;
    viewer.setResult(r);
    viewer.setUndercut(r.undercut ? r.undercut.flags : null, S.view.undercut);
    viewer.showSeam(r.seam, S.tab === 'mold', r.seam2);
    if (S.needFit) { relayout(); viewer.fit(); S.needFit = false; }
  } catch (err) {
    S.result = null; S.genError = err;
    viewer.setResult(null);
    toastError(err);
  } finally {
    genRunning = false;
    end();
    updateChips();
    updateLive();
    if (genQueued) { genQueued = false; runGenerate(); }
  }
}

// ------------------------------------------------------------------ naming
function partName(p, all) {
  if (p.kind === 'cast') {
    if (p.id === 'S') return t('body_S');
    return t('body_cast', { id: all.filter((q) => q.kind === 'cast').length > 1 ? p.id : '' }).trim();
  }
  const single = all.filter((q) => q.kind === 'print' && q.role === p.role).length === 1;
  const id = single ? '' : p.id;
  return t('part_' + p.role, { id }).trim();
}
function fileLabel(p) {
  const base = { half: 'half', box: 'casting_box', open: 'mold', jacket: 'jacket', base_master: 'base_with_master', base: 'base', master: 'master', segment: 'part', clamp: 'clamp', core: 'core' }[p.role] || 'part';
  return ['half', 'box', 'jacket', 'segment', 'clamp', 'core'].includes(p.role) ? `${base}_${p.id}` : base;
}
function materialName() { return S.params.make === 'plaster' && S.params.type !== 'shell' ? t('mat_plaster') : t('mat_silicone'); }
function isCast() { return S.params.type === 'shell' || S.params.make !== 'direct'; }

// ------------------------------------------------------------------ small UI components
function seg(options, value, onChange, full = true) {
  const el = h('div', { class: 'seg' + (full ? ' full' : '') });
  for (const o of options) {
    el.append(h('button', { type: 'button', class: o.v === value ? 'on' : '', 'data-v': String(o.v), onclick: () => {
      for (const b of el.children) b.classList.toggle('on', b.dataset.v === String(o.v));
      haptic('tick');
      onChange(o.v);
    } }, o.label));
  }
  return el;
}
function numBox(value, unit, onChange, opt = {}) {
  const input = h('input', { type: 'number', inputmode: 'decimal', step: opt.step || 'any', value: opt.auto && !value ? '' : String(value), placeholder: opt.auto ? t('auto') : '' });
  const box = h('span', { class: 'numbox' + (opt.auto && !value ? ' auto' : '') }, input, unit ? h('span', null, unit) : null);
  input.addEventListener('change', () => {
    let v = parseFloat(input.value.replace(',', '.'));
    if (!Number.isFinite(v)) v = opt.auto ? 0 : opt.min || 0;
    if (!(opt.auto && v === 0)) v = clamp(v, opt.min ?? -Infinity, opt.max ?? Infinity);
    input.value = opt.auto && !v ? '' : String(v);
    box.classList.toggle('auto', !!opt.auto && !v);
    onChange(v);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  box.setValue = (v) => { input.value = opt.auto && !v ? '' : String(v); box.classList.toggle('auto', !!opt.auto && !v); };
  return box;
}
/** Slider with number box bound to S.params[key]. */
function field(label, key, min, max, step, unit, opt = {}) {
  const get = opt.get || (() => S.params[key]);
  const set = opt.set || ((v) => { S.params[key] = v; });
  const digits = step < 1 ? (step < 0.1 ? 2 : 1) : 0;
  const round = (v) => +(+v).toFixed(digits);
  const range = h('input', { type: 'range', min: String(opt.auto ? min - step : min), max: String(max), step: String(step), value: String(opt.auto && !get() ? min - step : get()), 'aria-label': label });
  const box = numBox(get(), unit, (v) => { set(v); range.value = String(opt.auto && !v ? min - step : v); changed(); }, { min, max: opt.hardMax || max, step, auto: opt.auto });
  const changed = () => { if (opt.onChange) opt.onChange(); else scheduleGenerate(); };
  range.addEventListener('input', () => {
    let v = round(parseFloat(range.value));
    if (opt.auto && v < min) v = 0;
    set(v); box.setValue(v); changed();
  });
  return h('div', { class: 'field', 'data-key': key }, h('div', { class: 'head' }, h('label', null, label), box), range);
}
function toggleRow(label, checked, onChange) {
  const input = h('input', { type: 'checkbox', 'aria-label': label });
  input.checked = !!checked;
  input.addEventListener('change', () => { haptic('tick'); onChange(input.checked); });
  return h('div', { class: 'row' }, h('span', { class: 'lbl' }, label), h('label', { class: 'switch' }, input, h('i')));
}
function group(title, ...kids) { return h('div', { class: 'group' }, title ? h('h3', null, title) : null, ...kids); }

const ICONS = {
  block2: '<svg viewBox="0 0 46 46"><rect x="4" y="9" width="17" height="28" rx="3" fill="#5aa9e6"/><rect x="25" y="9" width="17" height="28" rx="3" fill="#6fd3a8"/><circle cx="23" cy="23" r="8" fill="#ff8a3d"/><rect x="21.5" y="6" width="3" height="10" fill="#ff8a3d"/></svg>',
  shell: '<svg viewBox="0 0 46 46"><path d="M6 40V14a17 17 0 0 1 34 0v26z" fill="#5aa9e6"/><path d="M11 40V15a12 12 0 0 1 24 0v25z" fill="#ff8fc0"/><path d="M16 40V17a7 7 0 0 1 14 0v23z" fill="#ff8a3d"/><rect x="3" y="39" width="40" height="4" rx="1.5" fill="#b9a6f5"/></svg>',
  open1: '<svg viewBox="0 0 46 46"><path d="M5 14h36v24a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z" fill="#5aa9e6"/><path d="M11 14h24v9c0 6-5 10-12 10s-12-4-12-10z" fill="#ff8a3d"/></svg>',
};

// ------------------------------------------------------------------ panels
function renderTabs() {
  const tabs = $('tabs');
  tabs.replaceChildren();
  for (const id of ['model', 'mold', 'details', 'export']) {
    tabs.append(h('button', { type: 'button', role: 'tab', class: S.tab === id ? 'on' : '', 'data-tab': id, onclick: () => {
      S.tab = id; $('app').classList.remove('collapsed'); renderTabs(); renderPanel(); relayout();
      viewer.showSeam(S.result ? S.result.seam : null, id === 'mold', S.result ? S.result.seam2 : null);
    } }, t('tab_' + id)));
  }
}

function modelPanel() {
  const m = S.model, info = m.info;
  const stateKey = { none: 'state_ok', merged: 'state_merged', reoriented: 'state_reoriented', holes: 'state_holes', rebuilt: 'state_rebuilt' }[info.repair] || 'state_ok';
  const kv = h('dl', { class: 'kv' },
    h('dt', null, t('file')), h('dd', null, S.fileName + (info.format ? ' · ' + info.format : '')),
    h('dt', null, t('size')), h('dd', { id: 'm-size' }, m.size.map((v) => num(v, 1)).join(' × ') + ' mm'),
    h('dt', null, t('volume')), h('dd', null, num(m.volume / 1000, 1) + ' cm³'),
    h('dt', null, t('triangles')), h('dd', null, num(m.triangles, 0)),
    h('dt', null, t('state')), h('dd', { class: info.repair === 'none' ? 'ok' : 'warnc' }, (info.repair === 'none' ? '✓ ' : '⚠ ') + t(stateKey)));
  const longest = Math.max(...m.size);
  const scaleBox = numBox(+S.scalePct.toFixed(1), '%', (v) => { S.scalePct = v; applyPlacement(); }, { min: 1, max: 10000 });
  const longBox = numBox(+longest.toFixed(1), 'mm', (v) => { S.scalePct = S.scalePct * v / longest; applyPlacement(); }, { min: 1, max: 2000 });
  const turn = (axis, deg) => { S.rot = mul3(deg === 90 ? ROT90[axis] : rotAbout(axis, deg), S.rot); haptic('tick'); applyPlacement(); };
  const rot = (axis) => h('button', { class: 'btn', type: 'button', 'data-rot': axis, onclick: () => turn(axis, S.rotStep) }, axis.toUpperCase() + ' ' + num(S.rotStep, 1) + '°');
  const stepBox = numBox(S.rotStep, '°', (v) => { S.rotStep = v; renderPanel(); }, { min: -180, max: 180 });
  const copyBox = (i) => numBox(S.copies[i], '', (v) => { S.copies[i] = Math.round(v); S.seamChosen = false; persist(); applyPlacement(); }, { min: 1, max: 8 });
  const gapBox = numBox(S.copyGap, 'mm', (v) => { S.copyGap = v; persist(); applyPlacement(); }, { min: 1, max: 100 });
  const shrinkBox = numBox(S.shrink, '%', (v) => { S.shrink = v; persist(); applyPlacement(); }, { min: 0, max: 30 });
  const shrinkSeg = seg([{ v: 0, label: t('shrink_none') }, { v: 13, label: t('shrink_slip') }, { v: 12, label: t('shrink_porcelain') }], [0, 12, 13].includes(S.shrink) ? S.shrink : -1,
    (v) => { S.shrink = v; persist(); applyPlacement(); });
  return [
    group(null, kv),
    info.repair === 'rebuilt' ? h('div', { class: 'warn' }, t('state_rebuilt_note', { res: num(info.repairResolution, 2) })) : null,
    longest < 5 || longest > 600 ? h('div', { class: 'warn' }, t(longest < 5 ? 'unit_small' : 'unit_large', { mm: num(longest, longest < 5 ? 2 : 0) })) : null,
    group(t('unit'), seg(Object.keys(UNITS).map((u) => ({ v: u, label: u })), S.unit, (u) => { S.unit = u; applyPlacement(); })),
    group(t('scale'),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('scale')), scaleBox),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('longest')), longBox)),
    group(t('rotate'),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('rot_step')), stepBox),
      h('div', { class: 'btnrow' }, rot('x'), rot('y'), rot('z')),
      h('div', { class: 'btnrow', style: 'margin-top:8px' },
        h('button', { class: 'btn', type: 'button', id: 'btn-layflat', onclick: layFlat }, t('lay_flat')),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { S.rot = I3.slice(); S.scalePct = 100; S.unit = 'mm'; S.copies = [1, 1]; S.shrink = 0; S.seamChosen = false; persist(); applyPlacement(); } }, t('reset'))),
      h('p', { class: 'hint' }, t('rot_hint'))),
    group(t('copies'),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('copies_grid')), h('span', { class: 'dims' }, copyBox(0), h('span', { class: 'val' }, '×'), copyBox(1))),
      S.copies[0] * S.copies[1] > 1 ? h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('copies_gap')), gapBox) : null,
      h('p', { class: 'hint' }, t('copies_hint'))),
    group(t('shrink'), shrinkSeg,
      h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'lbl' }, t('shrink_pct')), shrinkBox),
      h('p', { class: 'hint' }, S.shrink > 0 ? t('shrink_on', { pct: num((shrinkFactor() - 1) * 100, 1) }) : t('shrink_hint'))),
  ];
}

function moldPanel() {
  const P = S.params;
  const cards = h('div', { class: 'cards' });
  for (const ty of ['block2', 'shell', 'open1']) {
    cards.append(h('button', { type: 'button', class: 'tcard' + (P.type === ty ? ' on' : ''), 'data-type': ty, onclick: () => {
      if (P.type === ty) return;
      P.type = ty; haptic('tick'); S.needFit = true;
      if (ty === 'shell' && P.splitAxis === 'z') P.splitAxis = 'x';
      renderPanel(); scheduleGenerate(0);
    } }, h('span', { html: ICONS[ty] }), h('span', null, h('b', null, t('type_' + ty)), h('span', null, t('type_' + ty + '_d')))));
  }
  const out = [group(t('mold_type'), cards)];
  if (P.type !== 'shell') {
    out.push(group(t('make'),
      seg(['silicone', 'plaster', 'direct'].map((v) => ({ v, label: t('make_' + v) })), P.make, (v) => { P.make = v; S.needFit = true; renderPanel(); scheduleGenerate(0); }),
      h('p', { class: 'hint' }, t('make_' + P.make + '_d'))));
  }
  const wallLabel = P.type === 'shell' || P.make === 'silicone' ? t('wall_silicone') : P.make === 'plaster' ? t('wall_plaster') : t('wall');
  out.push(group(null, field(wallLabel, 'wall', 2, 40, 0.5, 'mm', { hardMax: 80 })));
  const multi = P.type === 'block2' && P.make === 'direct' && P.parts > 2;
  if (P.type === 'block2' && P.make === 'direct') {
    out.push(group(t('parts_n'),
      seg([2, 3, 4, 5, 6, 7, 8, 9].map((v) => ({ v, label: String(v) })), P.parts >= 3 && P.parts <= 9 ? P.parts : 2, (v) => {
        P.parts = v; S.needFit = true;
        if (v > 2 && P.splitAxis === 'z') P.splitAxis = 'x';
        renderPanel(); scheduleGenerate(0);
      }),
      multi ? field(t(P.parts > 4 ? 'axis_pos' : 'seam2_pos'), 'split2Pos', -100, 100, 1, '%', { get: () => Math.round((P.split2Pos || 0) * 100), set: (v) => { P.split2Pos = v / 100; } }) : null,
      h('p', { class: 'hint' }, t(!multi ? 'parts_hint' : P.parts > 4 ? 'parts_hint_fan' : 'parts_hint_multi'))));
    if (!multi) {
      out.push(group(t('core'),
        toggleRow(t('core_on'), !!P.core, (v) => {
          P.core = v; S.needFit = true;
          if (v && P.splitAxis === 'z') P.splitAxis = 'x';
          renderPanel(); scheduleGenerate(0);
        }),
        h('p', { class: 'hint' }, t('core_hint'))));
    }
  }
  if (P.type === 'open1') {
    out.push(group(t('shape'),
      seg([{ v: 'box', label: t('shape_box') }, { v: 'round', label: t('shape_round') }], P.boxShape === 'round' ? 'round' : 'box', (v) => { P.boxShape = v; S.needFit = true; scheduleGenerate(0); }),
      h('p', { class: 'hint' }, t('shape_hint'))));
  }
  if (P.type !== 'open1') {
    const cored = P.type === 'block2' && P.make === 'direct' && P.core && !multi;
    const axes = P.type === 'shell' || multi || cored ? ['x', 'y'] : ['x', 'y', 'z'];
    const axisSeg = seg(axes.map((v) => ({ v, label: t('seam_' + v) })), P.splitAxis, (v) => { P.splitAxis = v; S.seamChosen = true; scheduleGenerate(0); });
    out.push(group(t('seam'),
      h('div', { class: 'row', style: 'gap:8px' }, axisSeg, h('button', { class: 'btn', type: 'button', id: 'btn-autoseam', onclick: () => autoSeam(false) }, t('seam_auto'))),
      field(t('seam_pos'), 'splitPos', -100, 100, 1, '%', { get: () => Math.round(P.splitPos * 100), set: (v) => { P.splitPos = v / 100; S.seamChosen = true; } })));
  }
  if (P.type !== 'shell' && P.make !== 'silicone' && !multi) {
    out.push(group(t('fill'),
      toggleRow(t('fill_on'), P.fill, (v) => { P.fill = v; renderPanel(); scheduleGenerate(0); }),
      P.fill ? field(t('cavity_draft'), 'cavityDraft', 0, 10, 0.5, '°') : null,
      h('p', { class: 'hint' }, t('fill_hint'))));
  }
  out.push(h('div', { id: 'live-uc' }), h('div', { id: 'live-warn' }), h('div', { id: 'live-help' }));
  return out;
}

function detailsPanel() {
  const P = S.params;
  const out = [];
  const cast = isCast();
  const wickGroup = () => group(t('wick'),
    toggleRow(t('wick_on'), !!P.wick, (v) => { P.wick = v; renderPanel(); scheduleGenerate(0); }),
    P.wick ? field(t('wick_d'), 'wickD', 1, 5, 0.1, 'mm') : null,
    h('p', { class: 'hint' }, t(P.type === 'open1' ? 'wick_hint_open' : 'wick_hint')));
  if (P.type === 'block2') {
    out.push(group(t('keys'),
      seg(['sphere', 'cone', 'pin', 'none'].map((v) => ({ v, label: t('key_' + v) })), P.keyType, (v) => { P.keyType = v; scheduleGenerate(0); }),
      h('div', { style: 'height:8px' }),
      field(t('key_size'), 'keySize', 2, 14, 0.5, 'mm', { auto: true }),
      field(t('clearance'), 'clearance', 0, 1, 0.05, 'mm')));
    const manual = P.pourMode === 'manual';
    out.push(group(t('pour'),
      field(t('pour_d'), 'pourD', 2, 30, 0.5, 'mm'),
      field(t('funnel_d'), 'funnelD', 4, 50, 1, 'mm', { auto: true }),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('pour_pos')), seg([{ v: 'auto', label: t('pour_auto') }, { v: 'manual', label: t('pour_manual') }], P.pourMode, (v) => { P.pourMode = v; renderPanel(); scheduleGenerate(0); }, false)),
      manual ? field(t('pour_u'), 'pourU', 0, 100, 1, '%', { get: () => Math.round(P.pourU * 100), set: (v) => { P.pourU = v / 100; } }) : null,
      manual && P.splitAxis === 'z' ? field(t('pour_v'), 'pourV', 0, 100, 1, '%', { get: () => Math.round(P.pourV * 100), set: (v) => { P.pourV = v / 100; } }) : null));
    out.push(group(t('vents'), field(t('vent_count'), 'ventCount', 0, 6, 1, ''), field(t('vent_d'), 'ventD', 1, 5, 0.1, 'mm')));
    if (!cast) {
      out.push(group(t('bolts'), toggleRow(t('bolts'), P.bolts, (v) => { P.bolts = v; renderPanel(); scheduleGenerate(0); }),
        P.bolts ? field(t('bolt_d'), 'boltD', 2, 8.5, 0.1, 'mm') : null));
    }
    if (P.make !== 'silicone') {
      out.push(group(t('closure'), toggleRow(t('bands'), P.bands !== false, (v) => { P.bands = v; scheduleGenerate(0); }),
        h('p', { class: 'hint' }, t('bands_hint')),
        P.make === 'direct' ? toggleRow(t('pry'), P.pry !== false, (v) => { P.pry = v; scheduleGenerate(0); }) : null,
        P.make === 'direct' ? h('p', { class: 'hint' }, t('pry_hint')) : null));
    }
    out.push(wickGroup());
  }
  if (P.type === 'shell') {
    out.push(group(t('jacket'),
      field(t('jacket_wall'), 'jacketWall', 2, 12, 0.5, 'mm'),
      field(t('base_thick'), 'baseThick', 1.6, 10, 0.2, 'mm'),
      field(t('clearance'), 'clearance', 0, 1, 0.05, 'mm'),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('keys')), seg([{ v: 'sphere', label: t('key_sphere') }, { v: 'none', label: t('key_none') }], P.keyType === 'none' ? 'none' : 'sphere', (v) => { P.keyType = v; scheduleGenerate(0); }, false))));
    out.push(group(t('closure'),
      toggleRow(t('bands'), P.bands !== false, (v) => { P.bands = v; scheduleGenerate(0); }),
      toggleRow(t('clamps'), !!P.clamps, (v) => { P.clamps = v; S.needFit = true; scheduleGenerate(0); }),
      h('p', { class: 'hint' }, t('closure_hint'))));
    out.push(group(t('master'),
      seg([{ v: true, label: t('master_fused') }, { v: false, label: t('master_separate') }], P.masterFused, (v) => { P.masterFused = v; S.needFit = true; scheduleGenerate(0); }),
      h('div', { style: 'height:10px' }),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, t('neck')), seg(['auto', 'none', 'on'].map((v) => ({ v, label: t('neck_' + v) })), P.neck, (v) => { P.neck = v; renderPanel(); scheduleGenerate(0); }, false)),
      P.neck !== 'none' ? field(t('neck_d'), 'neckD', 4, 60, 1, 'mm', { auto: true }) : null));
    out.push(group(t('seam_fin'), seg(['none', 'one', 'both'].map((v) => ({ v, label: t('fin_' + v) })), P.seamFin, (v) => { P.seamFin = v; scheduleGenerate(0); })));
    out.push(group(t('pour'), field(t('pour_d'), 'pourD', 4, 30, 0.5, 'mm'), field(t('vent_count'), 'ventCount', 0, 6, 1, ''), field(t('vent_d'), 'ventD', 1, 5, 0.1, 'mm')));
    out.push(group(t('quality'), seg([{ v: 0, label: t('q_draft') }, { v: 1, label: t('q_normal') }, { v: 2, label: t('q_fine') }], P.quality, (v) => { P.quality = v; scheduleGenerate(0); })));
  }
  if (cast && P.type !== 'shell') {
    out.push(group(t('tool'), field(t('tool_wall'), 'toolWall', 1.2, 6, 0.2, 'mm'), field(t('tool_floor'), 'toolFloor', 1.2, 6, 0.2, 'mm'),
      P.make === 'plaster' ? field(t('draft'), 'draft', 0, 10, 0.5, '°') : null,
      P.type === 'open1' ? toggleRow(t('vol_mark'), P.volMark !== false, (v) => { P.volMark = v; scheduleGenerate(0); }) : null,
      P.type === 'open1' ? h('p', { class: 'hint' }, t('vol_mark_hint')) : null));
  }
  if (P.type === 'open1') out.push(wickGroup());
  return out;
}

function exportPanel() {
  const fmt = seg([{ v: '3mf', label: t('fmt_3mf') }, { v: 'stl-zip', label: t('fmt_stl') }], S.exp.format, (v) => { S.exp.format = v; persist(); });
  const bedBox = (i) => numBox(S.bed[i], '', (v) => { S.bed[i] = v; persist(); viewer.setBed(S.bed); updateLive(); if (i === 0) scheduleGenerate(); }, { min: 50, max: 2000 });
  const buttons = h('div', { class: 'btnrow', style: 'margin-top:14px' },
    h('button', { class: 'btn primary big', id: 'btn-save', type: 'button', onclick: () => doExport('save') }, t('save')),
    isNative || navigator.share ? h('button', { class: 'btn big', id: 'btn-share', type: 'button', onclick: () => doExport('share') }, t('share')) : null);
  const savedNote = h('div', { id: 'saved-note', class: 'saved-note', hidden: !S.savedAs }, S.savedAs ? '✓ ' + t('saved') + ': ' + S.savedAs : '');
  return [
    h('div', { id: 'live-warn' }),
    group(t('volumes'), h('div', { id: 'live-stats' }),
      isCast() && materialName() === t('mat_silicone')
        ? h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'lbl' }, t('mix_ratio')),
          seg(['1:1', '10:1', '100:5', '100:3'].map((v) => ({ v, label: v })), S.mix, (v) => { S.mix = v; persist(); updateLive(); }))
        : null),
    group(t('parts'), h('div', { id: 'live-parts' })),
    group(t('printer'), h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'X × Y × Z'), h('span', { class: 'dims' }, bedBox(0), bedBox(1), bedBox(2), h('span', { class: 'val' }, 'mm')))),
    group(t('format'), fmt, h('div', { style: 'height:6px' }), toggleRow(t('print_orient'), S.exp.printOrient, (v) => { S.exp.printOrient = v; persist(); })),
    buttons, savedNote,
  ];
}

function renderPanel() {
  const panel = $('panel');
  const keep = panel.scrollTop;
  let content;
  if (!S.model) content = [];
  else if (S.tab === 'model') content = modelPanel();
  else if (S.tab === 'mold') content = moldPanel();
  else if (S.tab === 'details') content = detailsPanel();
  else content = exportPanel();
  panel.replaceChildren(...content.filter(Boolean));
  panel.scrollTop = keep;
  updateLive();
}

function warningNodes() {
  const out = [];
  if (S.genError) out.push(h('div', { class: 'warn' }, errorText(S.genError)));
  const r = S.result;
  if (!r) return out;
  for (const w of r.warnings) {
    const key = 'w_' + w.code;
    const vars = { ...w, d: w.d !== undefined ? num(w.d, 0) : undefined };
    out.push(h('div', { class: 'warn' + (['neck_added', 'cores_reassigned', 'rigid_sprue', 'sprue_moved', 'undercut_filled', 'seam2_moved'].includes(w.code) ? ' info' : '') }, t(key, vars)));
  }
  const all = [...r.parts, ...r.bodies];
  for (const p of r.parts) {
    if (!fitsBed(p.printSize)) out.push(h('div', { class: 'warn' }, t('w_too_big', { name: partName(p, all) })));
  }
  return out;
}
function fitsBed(size) {
  const [x, y, z] = size, [bx, by, bz] = S.bed;
  return z <= bz + 0.01 && ((x <= bx + 0.01 && y <= by + 0.01) || (y <= bx + 0.01 && x <= by + 0.01));
}

function updateLive() {
  const r = S.result;
  const P = S.params;
  const uc = $('live-uc');
  if (uc) {
    uc.replaceChildren();
    if (r && r.undercut) {
      const pct = r.undercut.fraction * 100;
      const okay = pct < 0.5;
      uc.append(group(t('undercut'),
        h('div', { class: 'row' }, h('span', { class: okay ? 'ok' : (isCast() && P.make === 'silicone' ? 'warnc' : 'badc') }, okay ? '✓ ' + t('undercut_ok') : t('undercut_some', { pct: num(pct, 1) })),
          h('span', null)),
        toggleRow(t('undercut_show'), S.view.undercut, (v) => {
          S.view.undercut = v;
          if (v && S.view.explode < 0.3) { S.view.explode = 0.6; $('explode').value = 60; viewer.setExplode(0.6); viewer.fit(); }
          viewer.setUndercut(S.result && S.result.undercut ? S.result.undercut.flags : null, v);
        })));
    }
  }
  for (const el of document.querySelectorAll('#live-warn')) el.replaceChildren(h('div', { class: 'warns' }, ...warningNodes()));
  const help = $('live-help');
  if (help) {
    const key = P.type === 'shell' ? 'help_shell' : `help_${P.type}_${isCast() ? 'cast' : 'direct'}`;
    help.replaceChildren(h('div', { class: 'help' }, t(key, { mat: materialName() }), ' ',
      h('button', { class: 'link', type: 'button', id: 'btn-guide', onclick: openGuide }, t('guide_open'))));
  }
  const stats = $('live-stats');
  if (stats) {
    stats.replaceChildren();
    if (r) {
      const kv = h('dl', { class: 'kv' });
      const add = (k, v) => kv.append(h('dt', null, k), h('dd', null, v));
      add(t('cast_volume'), num(r.stats.modelVolume / 1000, 1) + ' ml');
      if (r.band) add(t('band_need'), t('band_need_v', { n: r.band.n, loop: num(r.band.loop, 0), a: num(r.band.loop / 3, 0), b: num(r.band.loop / 2.4, 0) }));
      if (r.bodies.length) {
        const ml = r.stats.castVolume / 1000;
        const dkey = P.make === 'plaster' && P.type !== 'shell' ? 'plaster' : 'silicone';
        add(t('material_needed', { mat: materialName() }), `${num(ml, 0)} ml · ${num(ml * S.dens[dkey], 0)} g`);
        const g = ml * 1.1 * S.dens[dkey];
        add(t('with_reserve'), `${num(ml * 1.1, 0)} ml · ${num(g, 0)} g`);
        if (dkey === 'silicone') {
          const [pa, pb] = S.mix.split(':').map(Number);
          const gb = g * pb / (pa + pb);
          add(t('mix', { ratio: S.mix }), `A ${num(g - gb, 0)} g + B ${num(gb, gb < 20 ? 1 : 0)} g`);
        } else {
          add(t('mix_plaster'), `${num(g * 1.4 / 2.4, 0)} g ${t('mat_plaster')} + ${num(g / 2.4, 0)} g ${t('water')}`);
        }
      }
      const cm3 = r.stats.printVolume / 1000;
      add(t('filament'), `${num(cm3, 0)} cm³ · ${num(cm3 * S.dens.filament, 0)} g`);
      stats.append(kv);
    }
  }
  const parts = $('live-parts');
  if (parts) {
    parts.replaceChildren();
    if (r) {
      const all = [...r.parts, ...r.bodies];
      const list = h('div', { class: 'partlist' });
      for (const p of r.parts) {
        const fits = fitsBed(p.printSize);
        list.append(h('div', { class: 'part' }, h('i', { style: 'background:' + (CSS_COLORS[p.id] || '#9aa7b4') }),
          h('span', null, partName(p, all), h('small', null, p.printSize.map((v) => num(v, 1)).join(' × ') + ' mm · ' + num(p.volume / 1000, 0) + ' cm³')),
          h('span', { class: fits ? 'ok' : 'badc' }, fits ? '✓ ' + t('fits') : t('too_big'))));
      }
      parts.append(list);
    }
  }
  const sb = $('btn-save'), sh = $('btn-share');
  if (sb) sb.disabled = !r;
  if (sh) sh.disabled = !r;
}

function updateChips() {
  const chips = $('part-chips');
  chips.replaceChildren();
  const r = S.result;
  if (!r) return;
  const all = [...r.parts, ...r.bodies];
  const print = S.view.mode === 'print';
  const hasBox = r.parts.some((p) => p.role === 'box');
  const items = [];
  if (!print && !r.parts.some((p) => p.role === 'base_master' || p.role === 'master')) items.push({ key: 'model', label: t('model'), color: CSS_COLORS.model });
  for (const p of r.parts) {
    if (!print && hasBox && p.role === 'box') continue;
    items.push({ key: 'print:' + p.id, label: partName(p, all), color: CSS_COLORS[p.id] || '#9aa7b4' });
  }
  if (!print) for (const b of r.bodies) items.push({ key: 'cast:' + b.id, label: partName(b, all), color: CSS_COLORS.cast });
  setTimeout(relayout, 0);
  for (const it of items) {
    const chip = h('button', { type: 'button', class: 'chip' + (viewer.isHidden(it.key) ? ' off' : ''), 'data-key': it.key, onclick: () => {
      const off = !viewer.isHidden(it.key);
      viewer.setHidden(it.key, off);
      chip.classList.toggle('off', off);
    } }, h('i', { style: 'background:' + it.color }), it.label);
    chips.append(chip);
  }
}

function renderViewTools() {
  const segMode = $('seg-mode');
  segMode.replaceChildren(seg([{ v: 'assembly', label: t('view_assembly') }, { v: 'print', label: t('view_print') }], S.view.mode, (v) => {
    S.view.mode = v;
    viewer.setMode(v);
    $('explode-wrap').hidden = v === 'print';
    updateChips();
    viewer.fit();
  }, false));
  $('lbl-explode').textContent = t('explode');
  $('btn-section').textContent = t('section');
  $('btn-section').classList.toggle('on', S.view.section);
  $('btn-fit').textContent = t('fit');
  $('explode-wrap').hidden = S.view.mode === 'print';
}

function renderWelcome() {
  const w = $('welcome');
  w.replaceChildren(h('div', { class: 'card' },
    h('h1', null, t('welcome_title')),
    h('p', { class: 'sub' }, t('app_tagline')),
    h('ol', { class: 'steps' },
      h('li', null, h('b', null, '1'), t('welcome_1')),
      h('li', null, h('b', null, '2'), t('welcome_2')),
      h('li', null, h('b', null, '3'), t('welcome_3'))),
    h('button', { class: 'btn primary big', id: 'welcome-open', type: 'button', onclick: pickFile }, t('open'), h('span', { style: 'font-weight:500;opacity:.75' }, '· ' + t('open_hint'))),
    S.last ? h('button', { class: 'btn big recent', id: 'welcome-recent', type: 'button', onclick: () => loadBlob(S.last.blob, S.last.name, { restored: true }) },
      h('span', null, t('recent')), h('b', null, S.last.name)) : null,
    h('div', { class: 'demo-row' }, ...DEMOS.map((k) => h('button', { class: 'btn', type: 'button', 'data-demo': k, onclick: () => loadDemo(k) }, t('demo_' + k)))),
    h('p', { class: 'note' }, t('welcome_note'))));
}

function renderAll() {
  document.documentElement.lang = getLang();
  $('btn-open').textContent = t('open');
  $('btn-menu').setAttribute('aria-label', t('menu'));
  renderWelcome();
  renderTabs();
  renderPanel();
  renderViewTools();
  updateChips();
}

// ------------------------------------------------------------------ export
async function doExport(action) {
  if (!S.result) { toastError({ code: 'nothing_to_export' }); return; }
  begin(t('stage_export'));
  try {
    const all = [...S.result.parts, ...S.result.bodies];
    const names = {};
    for (const p of S.result.parts) names[p.id] = fileLabel(p);
    void all;
    const ex = await call('export', { format: S.exp.format, printOrient: S.exp.printOrient, names, baseName: S.fileName });
    setStatus(t('save'), 0);
    const res = await saveFile(ex.fileName, ex.mime, ex.bytes, action, (f) => setStatus(t('save'), f));
    if (res.ok) {
      haptic('success');
      // Sharing only hands the file over; whether the other app stored it is not known here.
      if (!(action === 'share' && isNative)) {
        const name = isNative && res.message ? res.message : ex.fileName;
        toast(t('saved') + ': ' + name, 'good');
        S.savedAs = name;
        const note = $('saved-note');
        if (note) { note.textContent = '✓ ' + t('saved') + ': ' + name; note.hidden = false; }
      }
    } else if (res.message !== 'cancelled') {
      toast(t('save_failed') + (res.message === 'storage' ? ': ' + t('err_storage') : res.message ? ': ' + res.message : ''), 'err', 6000);
    }
  } catch (err) { toastError(err); } finally { end(); }
}

// ------------------------------------------------------------------ menu / dialogs
function closeMenu() { $('menu').hidden = true; }
function openMenu() {
  const m = $('menu');
  m.replaceChildren(
    h('h4', null, t('demo')),
    ...DEMOS.map((k) => h('button', { type: 'button', onclick: () => { closeMenu(); loadDemo(k); } }, t('demo_' + k))),
    h('h4', null, t('language')),
    h('button', { type: 'button', class: getLang() === 'de' ? 'on' : '', onclick: () => { setLang('de'); closeMenu(); renderAll(); } }, 'Deutsch'),
    h('button', { type: 'button', class: getLang() === 'en' ? 'on' : '', onclick: () => { setLang('en'); closeMenu(); renderAll(); } }, 'English'),
    h('h4', null, ''),
    h('button', { type: 'button', id: 'menu-guide', onclick: () => { closeMenu(); openGuide(); } }, t('guide')),
    h('button', { type: 'button', onclick: () => { closeMenu(); openAbout(); } }, t('about')));
  m.hidden = false;
}
function openGuide() {
  const P = S.params;
  const g = guide(getLang(), { type: P.type, cast: isCast(), mat: materialName(), wick: P.wick && P.type !== 'shell', copies: S.copies[0] * S.copies[1], core: !!(S.result && S.result.parts.some((p) => p.role === 'core')) });
  const d = $('dialog');
  const pairs = (list) => h('dl', { class: 'guide-dl' }, ...list.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
  d.replaceChildren(h('div', { class: 'card guide' },
    h('h2', null, g.title + ' · ' + t('type_' + P.type)),
    h('div', { class: 'guide-body' },
      h('h3', null, g.labels.steps),
      h('ol', null, ...g.steps.map((x) => h('li', null, x))),
      ...g.notes.map((x) => h('p', { class: 'guide-note' }, x)),
      h('h3', null, g.labels.print),
      h('ul', null, ...g.printTips.map((x) => h('li', null, x))),
      h('h3', null, g.labels.materials), pairs(g.materials),
      h('h3', null, g.labels.trouble), pairs(g.trouble)),
    h('button', { class: 'btn primary big', type: 'button', onclick: () => { d.hidden = true; } }, t('close'))));
  d.hidden = false;
}
function openAbout() {
  const info = appInfo();
  const d = $('dialog');
  d.replaceChildren(h('div', { class: 'card' },
    h('h2', null, '3D-Mold'),
    h('p', null, t('about_text')),
    h('dl', { class: 'kv', style: 'margin-bottom:16px' },
      h('dt', null, t('version')), h('dd', null, (info && info.versionName) || APP_VERSION),
      h('dt', null, 'Engine'), h('dd', null, 'Manifold · three.js')),
    h('button', { class: 'btn primary big', type: 'button', onclick: () => { d.hidden = true; } }, t('close'))));
  d.hidden = false;
}
function pickFile() { const f = $('file'); f.value = ''; f.click(); }

// ------------------------------------------------------------------ wiring
initLang();
$('app').classList.add('nosheet');
renderAll();
$('btn-open').addEventListener('click', pickFile);
$('btn-menu').addEventListener('click', (e) => { e.stopPropagation(); if ($('menu').hidden) openMenu(); else closeMenu(); });
document.addEventListener('click', (e) => { if (!$('menu').hidden && !$('menu').contains(e.target)) closeMenu(); });
$('dialog').addEventListener('click', (e) => { if (e.target === $('dialog')) $('dialog').hidden = true; });
$('file').addEventListener('change', async () => {
  const f = $('file').files && $('file').files[0];
  if (!f) return;
  loadBlob(f, f.name);
});
$('explode').addEventListener('input', () => { S.view.explode = $('explode').value / 100; viewer.setExplode(S.view.explode); viewer.fit(); });
$('btn-section').addEventListener('click', () => { S.view.section = !S.view.section; viewer.setSection(S.view.section); $('btn-section').classList.toggle('on', S.view.section); });
$('btn-fit').addEventListener('click', () => viewer.fit());
{
  // Tap toggles the panel; a swipe on the handle pulls it down or up.
  const handle = $('sheet-handle');
  let y0 = null, swiped = false;
  const set = (collapsed) => { $('app').classList.toggle('collapsed', collapsed); setTimeout(relayout, 240); relayout(); };
  handle.addEventListener('pointerdown', (e) => { y0 = e.clientY; swiped = false; try { handle.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ } });
  handle.addEventListener('pointermove', (e) => {
    if (y0 === null || swiped) return;
    const dy = e.clientY - y0;
    if (Math.abs(dy) > 18) { swiped = true; set(dy > 0); }
  });
  const done = () => { y0 = null; };
  handle.addEventListener('pointerup', done);
  handle.addEventListener('pointercancel', done);
  handle.addEventListener('click', () => { if (swiped) { swiped = false; return; } set(!$('app').classList.contains('collapsed')); });
}
$('sheet').addEventListener('transitionend', relayout);

window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadBlob(f, f.name);
});

onNativeImport(async (imp) => {
  try {
    const res = await fetch(imp.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    loadBlob(await res.blob(), imp.name || 'model.stl');
  } catch (err) { toastError({ code: 'internal', message: String(err) }); }
});
let backAt = 0;
setBackHandler(() => {
  if (!$('dialog').hidden) { $('dialog').hidden = true; return true; }
  if (!$('menu').hidden) { closeMenu(); return true; }
  // With a model open, the first press only warns: leaving closes the session.
  if (S.model && Date.now() - backAt > 2600) { backAt = Date.now(); toast(t('back_again'), '', 2400); return true; }
  markOpen(null); // the user leaves: the next start begins at the welcome page
  return false;
});

// Offer the model from the last session again - or reopen it right away when Android rebuilt
// the app under the user (system event, memory pressure, restarted WebView).
const rebuilt = !!(appInfo() || {}).restored;
const resume = rebuilt ? openMark() : null;
if (!rebuilt) markOpen(null);
lastModel().then((l) => {
  if (S.model) return;
  if (resume && resume.demo && DEMOS.includes(resume.demo)) { loadDemo(resume.demo, { restored: true }); return; }
  if (resume && resume.file && l && l.name === resume.file) { loadBlob(l.blob, l.name, { restored: true }); return; }
  if (l) { S.last = l; renderWelcome(); }
});

// Warm up the geometry engine so the first model loads without delay.
call('init', {}).then(() => {
  window.__moldReady = true;
  const note = document.getElementById('boot-note');
  if (note) note.remove();
}, (err) => { toastError(err); if (window.__bootFailed) window.__bootFailed(); });

// Test hook (used by the automated end-to-end tests).
window.__mold = { S, viewer, call, openGuide, loadBuffer, loadBlob, loadDemo, runGenerate, applyPlacement, version: APP_VERSION };
