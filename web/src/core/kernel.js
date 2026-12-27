// Mold generation kernel. Runs inside a Web Worker (or Node for tests).
// All lengths are millimetres. The placed model sits on z = 0, centred on the origin in x/y.
import { parseMeshFile, writeSTL, write3MF, writeZip, MoldError } from './meshio.js';
import { weldMesh, edgeStats, fixWinding, fillHoles, dropNegativeShells, bboxOf } from './weld.js';
import { TriBVH, distanceGrid, isoSurface, autoSpacing } from './voxel.js';
import { DEFAULT_PARAMS } from './params.js';

export { DEFAULT_PARAMS };

export { MoldError };

const AX = { x: 0, y: 1, z: 2 };

// Canonical frames: the parting plane normal becomes +z; for vertical seams "up" becomes +y.
// Each entry is a column-major 4x3 matrix (world -> canonical) and its inverse.
const FRAMES = {
  z: { m: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], inv: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], up: [0, 0, 1] },
  // (u, v, w) = (y, z, x)
  x: { m: [0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0], inv: [0, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0], up: [0, 1, 0] },
  // (u, v, w) = (-x, z, y)
  y: { m: [-1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0], inv: [-1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0], up: [0, 1, 0] },
};
const mat4 = (m) => [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1];
const applyDir = (m, v) => [
  m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
  m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
  m[2] * v[0] + m[5] * v[1] + m[8] * v[2],
];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function createKernel(wasm) {
  const { Manifold, Mesh, CrossSection } = wasm;
  let source = null;      // Manifold in file coordinates (mm), cleaned
  let sourceInfo = null;
  let model = null;       // placed model
  let modelArrays = null; // {vp, tv} of the placed model's display mesh (stride 3)
  let modelDisplay = null;
  let visCache = {};
  let placement = { matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1 };
  let result = null;      // last generate() output incl. live manifolds

  const del = (m) => { try { if (m && m.delete) m.delete(); } catch (e) { /* already freed */ } };

  class Scope {
    constructor() { this.items = []; }
    t(m) { this.items.push(m); return m; }
    keep(m) { const i = this.items.lastIndexOf(m); if (i >= 0) this.items.splice(i, 1); return m; }
    dispose() { for (const m of this.items) del(m); this.items.length = 0; }
  }

  function manifoldFromArrays(positions, indices) {
    const mesh = new Mesh({ numProp: 3, vertProperties: positions, triVerts: indices });
    return new Manifold(mesh);
  }

  function arraysOf(m) {
    const mesh = m.getMesh();
    const np = mesh.numProp;
    let vp = mesh.vertProperties;
    if (np !== 3) {
      const n = vp.length / np;
      const out = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { out[i * 3] = vp[i * np]; out[i * 3 + 1] = vp[i * np + 1]; out[i * 3 + 2] = vp[i * np + 2]; }
      vp = out;
    }
    return { vp, tv: mesh.triVerts };
  }

  /** Display mesh with crease normals: {positions, normals, indices}. */
  function displayMesh(m, sharpAngle = 38) {
    const s = new Scope();
    try {
      const withN = s.t(m.calculateNormals(sharpAngle));
      const mesh = withN.getMesh();
      const np = mesh.numProp, vp = mesh.vertProperties;
      const n = vp.length / np;
      const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        positions[i * 3] = vp[i * np]; positions[i * 3 + 1] = vp[i * np + 1]; positions[i * 3 + 2] = vp[i * np + 2];
        normals[i * 3] = vp[i * np + 3]; normals[i * 3 + 1] = vp[i * np + 4]; normals[i * 3 + 2] = vp[i * np + 5];
      }
      return { positions, normals, indices: new Uint32Array(mesh.triVerts) };
    } finally { s.dispose(); }
  }

  // ------------------------------------------------------------------ loading
  function cleanUnion(m, s) {
    // Resolve overlapping shells and drop inner voids (negative components).
    const comps = m.decompose();
    comps.forEach((c) => s.t(c));
    if (comps.length <= 1) return m;
    const solid = comps.filter((c) => c.volume() > 1e-9);
    if (solid.length === 0) return m;
    if (solid.length === 1) return solid[0];
    return s.t(Manifold.union(solid));
  }

  function meshArea(positions, indices) {
    let area = 0;
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
      const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
      const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
      area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    }
    return area;
  }

  /**
   * Last-resort repair: wraps the triangle soup with a surface at distance eps, keeps the
   * outer skin and shrinks it back by eps (a morphological closing). Gaps wider than 2*eps
   * would leave a hollow skin, so eps grows until the result is a real solid.
   */
  function voxelRebuild(positions, indices, progress) {
    const bb = bboxOf(positions);
    const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
    const h = Math.max(diag / 200, 0.12);
    const bvh = new TriBVH(positions, indices);
    const steps = [0.95, 2.5, 6, 14];
    let best = null;
    for (let i = 0; i < steps.length; i++) {
      const eps = steps[i] * h;
      const pad = eps + 2.5 * h;
      const bounds = { min: bb.min.map((v) => v - pad), max: bb.max.map((v) => v + pad) };
      const p0 = i / steps.length, pw = 1 / steps.length;
      const g1 = distanceGrid(bvh, bounds, h, { signed: false, levels: [eps], onProgress: (f) => progress && progress('repair', p0 + f * 0.45 * pw) });
      const wrap = isoSurface(g1, eps);
      const outer = dropNegativeShells(wrap.positions, wrap.indices);
      if (outer.length === 0) continue;
      let wrapped;
      try { wrapped = manifoldFromArrays(wrap.positions, outer); } catch (e) { continue; }
      const vol = wrapped.volume(), area = meshArea(wrap.positions, outer);
      del(wrapped);
      // A hollow skin has roughly volume = area * eps; a filled solid has far more.
      const hollow = vol < 1.6 * area * eps;
      if (hollow && i < steps.length - 1) continue;
      const bvh2 = new TriBVH(wrap.positions, outer, { signed: true });
      const g2 = distanceGrid(bvh2, bounds, g1.h, { signed: true, levels: [-eps], onProgress: (f) => progress && progress('repair', p0 + (0.5 + f * 0.45) * pw) });
      const shrunk = isoSurface(g2, -eps);
      if (shrunk.indices.length === 0) continue;
      try {
        const dense = manifoldFromArrays(shrunk.positions, dropNegativeShells(shrunk.positions, shrunk.indices));
        progress && progress('repair', p0 + 0.97 * pw);
        // The marching result is far denser than needed: merge what is flat within a tenth of a cell.
        const light = dense.simplify(g1.h * 0.1);
        light.numTri();
        del(dense);
        best = { m: light, resolution: g1.h, closing: eps };
      } catch (e) { best = null; }
      if (best) break;
    }
    if (!best) throw new MoldError('repair_failed');
    return best;
  }

  function loadMesh(raw, fileName, progress) {
    const s = new Scope();
    try {
      progress && progress('weld', 0);
      let positions = raw.positions;
      if (raw.unitScale && raw.unitScale !== 1) {
        positions = new Float32Array(positions.length);
        for (let i = 0; i < positions.length; i++) positions[i] = raw.positions[i] * raw.unitScale;
      }
      const welded = weldMesh(positions, raw.indices);
      if (welded.indices.length < 12) throw new MoldError('file_no_triangles');
      const es = edgeStats(welded.indices, welded.positions.length / 3);
      let m = null;
      let repair = 'none';
      let resolution = 0;
      let holesFilled = 0;
      let rebuildFrom = null;
      const attempt = (pos, idx, merge) => {
        let mesh = new Mesh({ numProp: 3, vertProperties: pos, triVerts: idx });
        if (merge) mesh = mesh.merge();
        return new Manifold(mesh);
      };
      progress && progress('solid', 0);
      try { m = attempt(welded.positions, welded.indices, false); } catch (e) { m = null; }
      if (!m) { try { m = attempt(welded.positions, welded.indices, true); repair = 'merged'; } catch (e) { m = null; } }
      if (!m) {
        const fixed = fixWinding(welded.positions, welded.indices);
        try { m = attempt(welded.positions, fixed, false); repair = 'reoriented'; } catch (e) { m = null; }
        if (!m) { try { m = attempt(welded.positions, fixed, true); repair = 'reoriented'; } catch (e) { m = null; } }
      }
      if (!m) {
        // Close open boundaries (missing triangles, open scans) and try again.
        const fixed = fixWinding(welded.positions, welded.indices);
        const closed = fillHoles(welded.positions, fixed);
        if (closed.filled > 0) {
          const again = fixWinding(closed.positions, closed.indices);
          try { m = attempt(closed.positions, again, false); repair = 'holes'; } catch (e) { m = null; }
          if (!m) { try { m = attempt(closed.positions, again, true); repair = 'holes'; } catch (e) { m = null; } }
          if (m) holesFilled = closed.filled;
          else { rebuildFrom = { positions: closed.positions, indices: again }; }
        }
      }
      if (m && m.volume() < 0) {
        // Entirely inside-out: flip every triangle.
        const mesh = m.getMesh();
        del(m);
        const tv = new Uint32Array(mesh.triVerts);
        for (let i = 0; i < tv.length; i += 3) { const t = tv[i + 1]; tv[i + 1] = tv[i + 2]; tv[i + 2] = t; }
        try { m = attempt(mesh.vertProperties, tv, false); if (repair === 'none') repair = 'reoriented'; } catch (e) { m = null; }
      }
      if (!m || m.isEmpty() || !(m.volume() > 1e-6)) {
        del(m);
        const src = rebuildFrom || welded;
        const rebuilt = voxelRebuild(src.positions, src.indices, progress);
        m = rebuilt.m; resolution = rebuilt.resolution; repair = 'rebuilt';
      }
      s.t(m);
      let clean = cleanUnion(m, s);
      if (!(clean.volume() > 1e-6)) throw new MoldError('model_empty');
      // Detach from scope: translate(0) gives an independent handle we own.
      const owned = clean.translate([0, 0, 0]);
      del(source);
      source = owned;
      const bb = source.boundingBox();
      sourceInfo = {
        name: fileName || 'model',
        format: raw.format || '',
        trianglesIn: (raw.indices ? raw.indices.length : raw.positions.length / 3) / 3 | 0,
        triangles: source.numTri(),
        size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]],
        volume: source.volume(),
        area: source.surfaceArea(),
        repair,
        repairResolution: resolution,
        holesFilled,
        openEdges: es.boundary,
        nonManifoldEdges: es.nonManifold,
        flippedEdges: es.misoriented,
        degenerate: welded.removedDegenerate,
        components: source.decompose().map((c) => { del(c); return 1; }).length,
      };
      placement = { matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1 };
      place();
      return modelState();
    } finally { s.dispose(); }
  }

  function loadFile(buffer, fileName, progress) {
    progress && progress('parse', 0);
    const raw = parseMeshFile(buffer, fileName);
    return loadMesh(raw, fileName, progress);
  }

  // ------------------------------------------------------------------ placement
  function place() {
    if (!source) return;
    const r = placement.matrix, sc = placement.scale;
    const s = new Scope();
    try {
      // Row-major 3x3 rotation -> column-major 4x4.
      const m4 = [r[0] * sc, r[3] * sc, r[6] * sc, 0, r[1] * sc, r[4] * sc, r[7] * sc, 0, r[2] * sc, r[5] * sc, r[8] * sc, 0, 0, 0, 0, 1];
      const rot = s.t(source.transform(m4));
      const bb = rot.boundingBox();
      const placed = rot.translate([-(bb.min[0] + bb.max[0]) / 2, -(bb.min[1] + bb.max[1]) / 2, -bb.min[2]]);
      del(model);
      model = placed;
      modelDisplay = displayMesh(model, 42);
      modelArrays = { vp: modelDisplay.positions, tv: modelDisplay.indices };
      visCache = {};
      clearResult();
    } finally { s.dispose(); }
  }

  function setPlacement(p) {
    if (p.matrix) placement.matrix = p.matrix.slice(0, 9);
    if (p.scale > 0) placement.scale = p.scale;
    place();
    return modelState();
  }

  function modelState() {
    const bb = model.boundingBox();
    return {
      info: sourceInfo,
      placement: { matrix: placement.matrix.slice(), scale: placement.scale },
      size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]],
      volume: model.volume(),
      area: model.surfaceArea(),
      triangles: model.numTri(),
      mesh: { positions: modelDisplay.positions.slice(), normals: modelDisplay.normals.slice(), indices: modelDisplay.indices.slice() },
    };
  }

  // ------------------------------------------------------------------ analysis
  /**
   * Per-face release data for a straight pull along one axis: which faces can be seen from
   * above / below (height buffer along the axis). Cached per placement.
   */
  function visibility(axisName) {
    if (visCache[axisName]) return visCache[axisName];
    const ax = AX[axisName];
    const ua = (ax + 1) % 3, va = (ax + 2) % 3;
    const { vp, tv } = modelArrays;
    const bb = model.boundingBox();
    const G = 320;
    const su = bb.max[ua] - bb.min[ua], sv = bb.max[va] - bb.min[va];
    const cell = Math.max(su, sv) / G || 1;
    const gu = Math.max(2, Math.ceil(su / cell) + 2), gv = Math.max(2, Math.ceil(sv / cell) + 2);
    const ou = bb.min[ua] - cell, ov = bb.min[va] - cell;
    const zmax = new Float32Array(gu * gv).fill(-Infinity), zmin = new Float32Array(gu * gv).fill(Infinity);
    const nT = tv.length / 3;
    for (let t = 0; t < nT; t++) {
      const a = tv[t * 3] * 3, b = tv[t * 3 + 1] * 3, c = tv[t * 3 + 2] * 3;
      const x0 = (vp[a + ua] - ou) / cell, y0 = (vp[a + va] - ov) / cell, z0 = vp[a + ax];
      const x1 = (vp[b + ua] - ou) / cell, y1 = (vp[b + va] - ov) / cell, z1 = vp[b + ax];
      const x2 = (vp[c + ua] - ou) / cell, y2 = (vp[c + va] - ov) / cell, z2 = vp[c + ax];
      const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
      if (Math.abs(den) < 1e-12) continue;
      const i0 = Math.max(0, Math.ceil(Math.min(x0, x1, x2) - 0.5)), i1 = Math.min(gu - 1, Math.floor(Math.max(x0, x1, x2) - 0.5));
      const j0 = Math.max(0, Math.ceil(Math.min(y0, y1, y2) - 0.5)), j1 = Math.min(gv - 1, Math.floor(Math.max(y0, y1, y2) - 0.5));
      for (let j = j0; j <= j1; j++) {
        const py = j + 0.5;
        for (let i = i0; i <= i1; i++) {
          const px = i + 0.5;
          const l0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / den;
          const l1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / den;
          const l2 = 1 - l0 - l1;
          if (l0 < -1e-6 || l1 < -1e-6 || l2 < -1e-6) continue;
          const z = l0 * z0 + l1 * z1 + l2 * z2;
          const k = i + gu * j;
          if (z > zmax[k]) zmax[k] = z;
          if (z < zmin[k]) zmin[k] = z;
        }
      }
    }
    const eps = Math.max(cell * 1.5, 0.05);
    // vis: 0 = wall parallel to the pull (always releases), 1 = seen from above, 2 = seen from below,
    // 4 = facing up but hidden, 8 = facing down but hidden.
    const vis = new Uint8Array(nT);
    const area = new Float32Array(nT), cw = new Float32Array(nT), tlo = new Float32Array(nT), tmid = new Float32Array(nT), thi = new Float32Array(nT);
    const cen = new Float32Array(nT * 3), nrm = new Float32Array(nT * 3);
    let areaAll = 0;
    for (let t = 0; t < nT; t++) {
      const a = tv[t * 3] * 3, b = tv[t * 3 + 1] * 3, c = tv[t * 3 + 2] * 3;
      const ex = vp[b] - vp[a], ey = vp[b + 1] - vp[a + 1], ez = vp[b + 2] - vp[a + 2];
      const fx = vp[c] - vp[a], fy = vp[c + 1] - vp[a + 1], fz = vp[c + 2] - vp[a + 2];
      const n = [ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx];
      const l = Math.hypot(n[0], n[1], n[2]) || 1e-30;
      area[t] = l / 2;
      areaAll += area[t];
      nrm[t * 3] = n[0] / l; nrm[t * 3 + 1] = n[1] / l; nrm[t * 3 + 2] = n[2] / l;
      cen[t * 3] = (vp[a] + vp[b] + vp[c]) / 3; cen[t * 3 + 1] = (vp[a + 1] + vp[b + 1] + vp[c + 1]) / 3; cen[t * 3 + 2] = (vp[a + 2] + vp[b + 2] + vp[c + 2]) / 3;
      cw[t] = cen[t * 3 + ax];
      tlo[t] = Math.min(vp[a + ax], vp[b + ax], vp[c + ax]); thi[t] = Math.max(vp[a + ax], vp[b + ax], vp[c + ax]);
      tmid[t] = vp[a + ax] + vp[b + ax] + vp[c + ax] - tlo[t] - thi[t];
      const na = n[ax] / l;
      if (Math.abs(na) < 0.03) continue;
      const i = clamp(Math.floor((cen[t * 3 + ua] - ou) / cell), 0, gu - 1), j = clamp(Math.floor((cen[t * 3 + va] - ov) / cell), 0, gv - 1);
      const k = i + gu * j;
      // Steep faces change height quickly inside one buffer cell: widen the tolerance with the slope.
      const tol = eps + cell * 2 * Math.sqrt(Math.max(0, 1 - na * na)) / Math.abs(na);
      if (na > 0) vis[t] = cw[t] >= zmax[k] - tol ? 1 : 4;
      else vis[t] = cw[t] <= zmin[k] + tol ? 2 : 8;
    }
    return (visCache[axisName] = { ax, vis, area, cw, cen, nrm, tlo, tmid, thi, areaAll, min: bb.min[ax], max: bb.max[ax] });
  }

  /**
   * "Lay flat": finds the face the model rests on best (largest flat support, judged on the
   * convex hull and on the real surface) and returns the placement rotation that puts it on
   * the bed.
   */
  function layFlat() {
    if (!model) throw new MoldError('no_model');
    const s = new Scope();
    try {
      const g = s.t(model.hull()).getMesh();
      const hp = g.vertProperties, np = g.numProp, ht = g.triVerts;
      const clusters = [];
      const cosTol = Math.cos(2.5 * Math.PI / 180);
      for (let t = 0; t < ht.length; t += 3) {
        const a = ht[t] * np, b = ht[t + 1] * np, c = ht[t + 2] * np;
        const ex = hp[b] - hp[a], ey = hp[b + 1] - hp[a + 1], ez = hp[b + 2] - hp[a + 2];
        const fx = hp[c] - hp[a], fy = hp[c + 1] - hp[a + 1], fz = hp[c + 2] - hp[a + 2];
        const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
        const l = Math.hypot(nx, ny, nz);
        if (l < 1e-12) continue;
        const n = [nx / l, ny / l, nz / l];
        let cl = null;
        for (const k of clusters) if (k.n[0] * n[0] + k.n[1] * n[1] + k.n[2] * n[2] > cosTol) { cl = k; break; }
        if (!cl) { cl = { n, sum: [0, 0, 0], area: 0, d: 0, real: 0 }; clusters.push(cl); }
        cl.area += l / 2;
        cl.sum[0] += nx; cl.sum[1] += ny; cl.sum[2] += nz;
        cl.d = Math.max(cl.d, n[0] * hp[a] + n[1] * hp[a + 1] + n[2] * hp[a + 2]);
      }
      if (!clusters.length) return { matrix: placement.matrix.slice(), changed: false };
      for (const k of clusters) { const l = Math.hypot(...k.sum) || 1; k.n = k.sum.map((v) => v / l); }
      clusters.sort((p, q) => q.area - p.area);
      const top = clusters.slice(0, 16);
      // Real surface lying in each candidate plane: a true flat base beats a bridging hull face.
      const { vp, tv } = modelArrays;
      const bb = model.boundingBox();
      const tol = Math.max(0.05, Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]) * 0.004);
      for (let t = 0; t < tv.length; t += 3) {
        const a = tv[t] * 3, b = tv[t + 1] * 3, c = tv[t + 2] * 3;
        const ex = vp[b] - vp[a], ey = vp[b + 1] - vp[a + 1], ez = vp[b + 2] - vp[a + 2];
        const fx = vp[c] - vp[a], fy = vp[c + 1] - vp[a + 1], fz = vp[c + 2] - vp[a + 2];
        const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
        const l = Math.hypot(nx, ny, nz);
        if (l < 1e-12) continue;
        const cx = (vp[a] + vp[b] + vp[c]) / 3, cy = (vp[a + 1] + vp[b + 1] + vp[c + 1]) / 3, cz = (vp[a + 2] + vp[b + 2] + vp[c + 2]) / 3;
        for (const k of top) {
          if ((nx * k.n[0] + ny * k.n[1] + nz * k.n[2]) / l < 0.985) continue;
          if (Math.abs(k.n[0] * cx + k.n[1] * cy + k.n[2] * cz - k.d) < tol) k.real += l / 2;
        }
      }
      let best = top[0];
      for (const k of top) if (k.real + 0.25 * k.area > best.real + 0.25 * best.area) best = k;
      // Rotation that turns the face normal straight down.
      const n = best.n, c = -n[2];
      if (c > 0.99999) return { matrix: placement.matrix.slice(), changed: false };
      let R;
      if (c < -0.99999) R = [1, 0, 0, 0, -1, 0, 0, 0, -1];
      else {
        const v = [-n[1], n[0], 0]; // n x (0,0,-1)
        const k = 1 / (1 + c);
        R = [
          1 - k * (v[1] * v[1]), k * v[0] * v[1], v[1],
          k * v[0] * v[1], 1 - k * (v[0] * v[0]), -v[0],
          -v[1], v[0], 1 - k * (v[0] * v[0] + v[1] * v[1]),
        ];
      }
      const M = placement.matrix, out = new Array(9);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) out[i * 3 + j] = R[i * 3] * M[j] + R[i * 3 + 1] * M[3 + j] + R[i * 3 + 2] * M[6 + j];
      return { matrix: out, changed: true };
    } finally { s.dispose(); }
  }

  /** Share of triangle t that lies below the plane at `pos` (exact for a planar cut). */
  function fracBelow(V, t, pos) {
    const h0 = V.tlo[t], h2 = V.thi[t];
    if (pos <= h0) return 0;
    if (pos >= h2) return 1;
    const h1 = V.tmid[t];
    if (pos <= h1) return ((pos - h0) * (pos - h0)) / ((h1 - h0) * (h2 - h0));
    return 1 - ((h2 - pos) * (h2 - pos)) / ((h2 - h1) * (h2 - h0));
  }

  /**
   * Undercut analysis for a straight pull along `axis` with the seam at `pos` (world coordinate).
   * The half above the seam pulls up, the one below pulls down. Returns the undercut area
   * fraction and, on request, per-triangle flags aligned with the model's display mesh.
   */
  function undercut(axisName, pos, wantFlags, opt = {}) {
    const V = visibility(axisName);
    const nT = V.vis.length;
    const flags = wantFlags ? new Uint8Array(nT) : null;
    let areaBad = 0;
    const retry = [], retryPts = [], retryBad = [];
    for (let t = 0; t < nT; t++) {
      const v = V.vis[t];
      if (v === 0) continue;
      if (opt.openBase && (v & 10) && V.cw[t] < V.min + 0.06) continue; // open face of a one-piece mold
      // The part of the face above the seam has to be seen from above, the rest from below.
      const fb = fracBelow(V, t, pos);
      const bad = v === 1 ? fb : v === 2 ? 1 - fb : 1;
      if (bad < 1e-4) continue;
      if (opt.coreTest && (v === 1 || v === 2)) {
        // Releasable in the other direction: fine if a core of the other half touches this face.
        retry.push(t); retryBad.push(bad);
        retryPts.push([V.cen[t * 3] + V.nrm[t * 3] * 0.05, V.cen[t * 3 + 1] + V.nrm[t * 3 + 1] * 0.05, V.cen[t * 3 + 2] + V.nrm[t * 3 + 2] * 0.05]);
      } else { areaBad += V.area[t] * bad; if (flags && bad > 0.4) flags[t] = 1; }
    }
    if (retryPts.length) {
      const side = opt.coreTest(retryPts); // +1: carried by the upper half, -1: lower half, 0: no core
      for (let q = 0; q < retry.length; q++) {
        const t = retry[q];
        const ok = side[q] !== 0 && (side[q] > 0) === (V.vis[t] === 1);
        if (!ok) { areaBad += V.area[t] * retryBad[q]; if (flags && retryBad[q] > 0.4) flags[t] = 1; }
      }
    }
    return { fraction: V.areaAll > 0 ? areaBad / V.areaAll : 0, flags, pos };
  }

  function seamWorldPos(axisName, splitPos) {
    const bb = model.boundingBox();
    const ax = AX[axisName];
    const c = (bb.min[ax] + bb.max[ax]) / 2, half = (bb.max[ax] - bb.min[ax]) / 2;
    return c + clamp(splitPos, -1, 1) * half * 0.96;
  }

  /**
   * Suggests seam orientation and position with the least undercut. For vertical seams the
   * plane preferably runs through the highest point, so that the pouring channel ends there.
   */
  function suggestSeam() {
    const top = topPointOf(modelArrays, 2);
    const bb = model.boundingBox();
    const out = [];
    for (const a of ['x', 'y', 'z']) {
      const V = visibility(a);
      const ax = AX[a];
      const c = (bb.min[ax] + bb.max[ax]) / 2, half = (bb.max[ax] - bb.min[ax]) / 2 || 1;
      // Preferred position: through the top point (vertical seams) or the middle.
      let pref = a === 'z' ? 0 : clamp((top[ax] - c) / (half * 0.96), -0.85, 0.85);
      pref = Math.abs(pref) < 0.02 ? 0 : Math.round(pref * 100) / 100;
      const cands = [pref];
      for (let i = -10; i <= 10; i++) cands.push(i / 10);
      // Bad area as a function of the seam position, evaluated for every candidate at once.
      let best = null;
      for (const sp of cands) {
        const pos = c + sp * half * 0.96;
        let bad = 0, crosses = false;
        for (let t = 0; t < V.vis.length; t++) {
          if (!crosses && V.tlo[t] < pos && V.thi[t] > pos) crosses = true;
          const v = V.vis[t];
          if (v === 0) continue;
          bad += V.area[t] * (v === 1 ? fracBelow(V, t, pos) : v === 2 ? 1 - fracBelow(V, t, pos) : 1);
        }
        if (!crosses) continue; // the plane has to cut the model
        const fraction = V.areaAll > 0 ? bad / V.areaAll : 0;
        // Small penalty for leaving the preferred position, so ties stay where pouring works best.
        const score = fraction + Math.abs(sp - pref) * 0.004;
        if (!best || score < best.score - 1e-9) best = { axis: a, splitPos: sp, fraction, score };
      }
      if (best) out.push(best);
    }
    if (!out.length) return { best: 'x', splitPos: 0, options: [{ axis: 'x', splitPos: 0, fraction: 0, score: 0 }] };
    out.sort((p, q) => p.score - q.score);
    return { best: out[0].axis, splitPos: out[0].splitPos, options: out };
  }

  // ------------------------------------------------------------------ building blocks
  function box(s, min, max) {
    return s.t(s.t(Manifold.cube([max[0] - min[0], max[1] - min[1], max[2] - min[2]])).translate(min));
  }
  const circSeg = (r) => clamp(Math.round(r * 8), 20, 72);
  /** Frustum along +z from z0 to z1. */
  /** Rectangle lo..hi at height zA that widens by e on every side towards zB. */
  function taperBox(s, lo, hi, zA, zB, e) {
    const pts = [];
    for (const [z, d] of [[zA, 0], [zB, e]]) {
      for (const x of [lo[0] - d, hi[0] + d]) for (const y of [lo[1] - d, hi[1] + d]) pts.push([x, y, z]);
    }
    return s.t(Manifold.hull(pts));
  }
  function frustumZ(s, x, y, z0, z1, r0, r1) {
    return s.t(s.t(Manifold.cylinder(z1 - z0, r0, r1, circSeg(Math.max(r0, r1)))).translate([x, y, z0]));
  }
  /** Frustum along +y from y0 to y1 (centred on x, z). */
  function frustumY(s, x, z, y0, y1, r0, r1) {
    const c = s.t(Manifold.cylinder(y1 - y0, r0, r1, circSeg(Math.max(r0, r1))));
    // Rotate +z onto +y: rotation about x by -90 degrees.
    return s.t(s.t(c.rotate([-90, 0, 0])).translate([x, y0, z]));
  }
  function channel(s, along, a, b, c0, c1, r0, r1, funnelR) {
    // along 'z': a,b = x,y ; along 'y': a,b = x,z. Slight taper plus a funnel at the far end.
    const L = c1 - c0;
    const mk = along === 'z' ? (p0, p1, q0, q1) => frustumZ(s, a, b, p0, p1, q0, q1) : (p0, p1, q0, q1) => frustumY(s, a, b, p0, p1, q0, q1);
    const body = mk(c0, c1 + 0.01, r0, r1);
    if (!(funnelR > r1 + 0.2)) return body;
    const fh = clamp(funnelR - r1 + 1.5, 2, L * 0.6);
    const fun = mk(c1 - fh, c1 + 0.01, r1 * 0.98, funnelR);
    return s.t(body.add(fun));
  }

  function topPointOf(arrays, axis /* index */) {
    const { vp } = arrays;
    let top = -Infinity;
    for (let i = axis; i < vp.length; i += 3) if (vp[i] > top) top = vp[i];
    let bottom = Infinity;
    for (let i = axis; i < vp.length; i += 3) if (vp[i] < bottom) bottom = vp[i];
    const band = Math.max(0.02, (top - bottom) * 0.004);
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let i = 0; i < vp.length; i += 3) {
      if (vp[i + axis] >= top - band) { sx += vp[i]; sy += vp[i + 1]; sz += vp[i + 2]; n++; }
    }
    sx /= n; sy /= n; sz /= n;
    let best = -1, bd = Infinity;
    for (let i = 0; i < vp.length; i += 3) {
      if (vp[i + axis] >= top - band) {
        const d = (vp[i] - sx) ** 2 + (vp[i + 1] - sy) ** 2 + (vp[i + 2] - sz) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
    }
    return [vp[best], vp[best + 1], vp[best + 2]];
  }

  /** Local maxima of the surface along `axis`, highest first. */
  function localMaxima(arrays, axis) {
    const { vp, tv } = arrays;
    const nV = vp.length / 3;
    const isMax = new Uint8Array(nV).fill(1);
    for (let t = 0; t < tv.length; t += 3) {
      const a = tv[t], b = tv[t + 1], c = tv[t + 2];
      const ha = vp[a * 3 + axis], hb = vp[b * 3 + axis], hc = vp[c * 3 + axis];
      if (ha < hb || ha < hc) isMax[a] = 0;
      if (hb < ha || hb < hc) isMax[b] = 0;
      if (hc < ha || hc < hb) isMax[c] = 0;
    }
    const out = [];
    for (let v = 0; v < nV; v++) if (isMax[v]) out.push([vp[v * 3], vp[v * 3 + 1], vp[v * 3 + 2]]);
    out.sort((p, q) => q[axis] - p[axis]);
    return out;
  }

  function pickSpaced(cands, taken, minDist, count, dist) {
    const out = [];
    for (const c of cands) {
      if (out.length >= count) break;
      let ok = true;
      for (const t of taken) if (dist(c, t.p) < t.r + minDist * 0.5) { ok = false; break; }
      if (ok) for (const o of out) if (dist(c, o) < minDist) { ok = false; break; }
      if (ok) out.push(c);
    }
    return out;
  }

  function keySolids(s, type, x, y, z, r, clr, dir) {
    // Returns [pin, socket] centred at (x, y) on the plane z; the pin points along dir (+1/-1).
    const mirror = (m) => (dir > 0 ? m : s.t(s.t(m.translate([0, 0, -z])).mirror([0, 0, 1])).translate([0, 0, z]));
    let pin, socket;
    if (type === 'sphere') {
      pin = s.t(s.t(Manifold.sphere(r, circSeg(r) * 2)).translate([x, y, z]));
      socket = s.t(s.t(Manifold.sphere(r + clr, circSeg(r) * 2)).translate([x, y, z]));
      return [pin, socket];
    }
    const h = type === 'cone' ? r * 1.1 : r * 1.4;
    const top = type === 'cone' ? r * 0.5 : r * 0.88;
    pin = frustumZ(s, x, y, z - 0.6, z + h, r, top);
    socket = frustumZ(s, x, y, z - 0.6, z + h + clr * 1.5, r + clr, top + clr);
    return [s.t(mirror(pin)), s.t(mirror(socket))];
  }

  function offsetSurfaces(m, levels, quality, bounds, progress, stage) {
    // Signed distance grid of a valid solid; returns one Manifold per iso level.
    const arr = arraysOf(m);
    const bb = m.boundingBox();
    const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]);
    const hi = Math.max(...levels);
    const h = autoSpacing(diag + 2 * hi, quality, Math.min(...levels.map((l) => Math.abs(l))));
    const pad = hi + 2.5 * h;
    const gb = bounds || { min: bb.min.map((v) => v - pad), max: bb.max.map((v) => v + pad) };
    const bvh = new TriBVH(arr.vp, arr.tv, { signed: true });
    const grid = distanceGrid(bvh, gb, h, { signed: true, levels, onProgress: (f) => progress && progress(stage, f * 0.8) });
    return levels.map((lv, i) => {
      const iso = isoSurface(grid, lv);
      const idx = dropNegativeShells(iso.positions, iso.indices);
      progress && progress(stage, 0.8 + 0.2 * (i + 1) / levels.length);
      return manifoldFromArrays(iso.positions, idx);
    });
  }

  // ------------------------------------------------------------------ mold types
  function clearResult() {
    if (!result) return;
    for (const p of result.parts) del(p.m);
    for (const b of result.bodies) del(b.m);
    result = null;
  }

  function touchesWalls(m, lo, hi, eps) {
    const bb = m.boundingBox();
    return bb.min[0] <= lo[0] + eps || bb.max[0] >= hi[0] - eps || bb.min[1] <= lo[1] + eps || bb.max[1] >= hi[1] - eps;
  }

  /** Two-part block mold in the canonical frame. Returns {lower, upper, warnings, block, seam}. */
  function buildBlock2(s, Mc, P, frame, warnings, progress) {
    const vertical = frame !== FRAMES.z;
    const bb = Mc.boundingBox();
    const wall = P.wall;
    const cz = (bb.min[2] + bb.max[2]) / 2, hz = (bb.max[2] - bb.min[2]) / 2;
    const seam = cz + clamp(P.splitPos, -1, 1) * hz * 0.96;
    const r0 = Math.max(0.5, P.pourD / 2);
    const funnelR = P.funnelD > 0 ? P.funnelD / 2 : Math.min(r0 * 2.1, r0 + 7);
    const topMargin = Math.max(wall, 4);
    const lo = [bb.min[0] - wall, bb.min[1] - wall, bb.min[2] - wall];
    const hi = [bb.max[0] + wall, bb.max[1] + (vertical ? topMargin : wall), bb.max[2] + (vertical ? wall : topMargin)];
    // Draft: rigid (plaster) halves widen towards their back so they slide out of the casting box.
    const tanD = P.make === 'plaster' ? Math.tan(P.draft * Math.PI / 180) : 0;
    const block = tanD > 0
      ? s.t(taperBox(s, lo, hi, seam, lo[2], tanD * (seam - lo[2])).add(taperBox(s, lo, hi, seam, hi[2], tanD * (hi[2] - seam))))
      : box(s, lo, hi);
    progress && progress('cavity', 0.1);
    let mold = s.t(block.subtract(Mc));

    // --- pouring channels and vents (cut before splitting so both halves share them).
    // Every separate body of the model gets its own channel.
    const arr = arraysOf(Mc);
    const cuts = [];
    const taken = [];
    let solids = [Mc];
    if (sourceInfo && sourceInfo.components > 1) {
      const comps = Mc.decompose();
      comps.forEach((c) => s.t(c));
      comps.sort((p, q) => q.volume() - p.volume());
      solids = comps.slice(0, 12);
    }
    const manual = P.pourMode === 'manual';
    let missed = 0;
    if (!vertical) {
      solids.forEach((body, bi) => {
        let tp;
        if (bi === 0 && manual) {
          const x = bb.min[0] + clamp(P.pourU, 0, 1) * (bb.max[0] - bb.min[0]);
          const y = bb.min[1] + clamp(P.pourV, 0, 1) * (bb.max[1] - bb.min[1]);
          const hits = Mc.rayCast([x, y, hi[2] + 1], [x, y, lo[2] - 1]);
          if (hits && hits.length) tp = [x, y, Math.max(...hits.map((h) => h.position[2]))];
          else warnings.push({ code: 'pour_off_model' });
        }
        if (!tp) tp = topPointOf(solids.length === 1 ? arr : arraysOf(body), 2);
        const embed = Math.min(1.2, hz * 0.2);
        cuts.push(channel(s, 'z', tp[0], tp[1], tp[2] - embed, hi[2], r0, r0 + (hi[2] - tp[2]) * 0.06, funnelR));
        taken.push({ p: tp, r: Math.max(funnelR, r0) });
      });
      if (P.ventCount > 0 && P.ventD > 0) {
        const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
        const vents = pickSpaced(localMaxima(arr, 2), taken, Math.max(P.ventD * 4, 6), P.ventCount, d2);
        for (const v of vents) cuts.push(frustumZ(s, v[0], v[1], v[2] - Math.min(0.8, hz * 0.1), hi[2] + 0.01, P.ventD / 2, P.ventD / 2 + 0.3));
      }
    } else {
      // Channels lie in the seam plane so that both halves release them.
      const maxima = [];
      solids.forEach((body, bi) => {
        const polys = s.t(body.slice(seam)).toPolygons();
        if (!polys.length) { missed++; return; }
        let tp = null;
        if (bi === 0 && manual) {
          const x = bb.min[0] + clamp(P.pourU, 0, 1) * (bb.max[0] - bb.min[0]);
          let best = -Infinity;
          for (const poly of polys) {
            for (let i = 0; i < poly.length; i++) {
              const a = poly[i], b = poly[(i + 1) % poly.length];
              if ((a[0] - x) * (b[0] - x) <= 0 && a[0] !== b[0]) {
                const y = a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]);
                if (y > best) best = y;
              }
            }
          }
          if (best > -Infinity) tp = [x, best];
          else warnings.push({ code: 'pour_off_model' });
        }
        const own = [];
        for (const poly of polys) {
          const n = poly.length;
          for (let i = 0; i < n; i++) {
            const p = poly[i], a = poly[(i + n - 1) % n], b = poly[(i + 1) % n];
            if (p[1] >= a[1] && p[1] >= b[1] && (p[1] > a[1] || p[1] > b[1])) own.push([p[0], p[1]]);
          }
        }
        own.sort((p, q) => q[1] - p[1]);
        if (!tp) tp = own[0] || polys[0][0];
        const embed = Math.min(1.2, (bb.max[1] - bb.min[1]) * 0.1);
        cuts.push(channel(s, 'y', tp[0], seam, tp[1] - embed, hi[1] + tanD * (funnelR + 0.5), r0, r0 + (hi[1] - tp[1]) * 0.06, funnelR));
        taken.push({ p: tp, r: Math.max(funnelR, r0) });
        maxima.push(...own);
      });
      if (!cuts.length) throw new MoldError('seam_misses_model');
      if (missed) warnings.push({ code: 'body_no_sprue', n: missed });
      maxima.sort((p, q) => q[1] - p[1]);
      if (P.ventCount > 0 && P.ventD > 0) {
        const d1 = (a, b) => Math.abs(a[0] - b[0]);
        const vents = pickSpaced(maxima, taken, Math.max(P.ventD * 4, 6), P.ventCount, d1);
        for (const v of vents) cuts.push(frustumY(s, v[0], seam, v[1] - 0.6, hi[1] + 0.01 + tanD * (P.ventD / 2 + 1), P.ventD / 2, P.ventD / 2 + 0.3));
      }
    }
    if (cuts.length) mold = s.t(mold.subtract(cuts.length === 1 ? cuts[0] : s.t(Manifold.union(cuts))));
    progress && progress('split', 0.35);

    // --- split, then hand loose cores to the half that can carry them
    const [up0, low0] = mold.splitByPlane([0, 0, 1], seam);
    s.t(up0); s.t(low0);
    const eps = 1e-3;
    const sortOut = (half) => {
      const comps = half.decompose();
      comps.forEach((c) => s.t(c));
      const main = [], loose = [];
      for (const c of comps) (touchesWalls(c, lo, hi, eps) ? main : loose).push(c);
      return { main, loose };
    };
    const U = sortOut(up0), L = sortOut(low0);
    const join = (list) => (list.length === 0 ? null : list.length === 1 ? list[0] : s.t(Manifold.union(list)));
    let upper = join([...U.main, ...L.loose]);
    let lower = join([...L.main, ...U.loose]);
    if (!upper || !lower) throw new MoldError('seam_misses_model');
    const cores = U.loose.length + L.loose.length;
    const coreSolids = [...L.loose.map((m) => ({ m, above: true })), ...U.loose.map((m) => ({ m, above: false }))];
    if (cores > 0) {
      warnings.push({ code: 'cores_reassigned', n: cores });
      // Anything still floating cannot be held by either half.
      let floating = 0;
      for (const half of [upper, lower]) {
        const comps = half.decompose();
        comps.forEach((c) => s.t(c));
        for (const c of comps) if (!touchesWalls(c, lo, hi, eps)) floating++;
      }
      if (floating > 0) warnings.push({ code: 'floating_cores', n: floating });
    }
    progress && progress('keys', 0.6);

    // --- registration keys in the four corners of the flange
    const keys = [];
    if (P.keyType !== 'none') {
      let kd = P.keySize > 0 ? P.keySize : clamp(wall * 0.55, 3, 12);
      kd = Math.min(kd, wall - 1.6);
      if (kd < 1.8) warnings.push({ code: 'keys_omitted' });
      else {
        const kr = kd / 2;
        const inset = Math.max(wall / 2, kr + 0.8);
        const corners = [[lo[0] + inset, lo[1] + inset], [hi[0] - inset, lo[1] + inset], [lo[0] + inset, hi[1] - inset], [hi[0] - inset, hi[1] - inset]];
        corners.forEach((c, i) => {
          const r = i === 3 ? kr * 0.75 : kr; // one smaller key makes the pairing unambiguous
          for (const t of taken) {
            const d = vertical ? Math.abs(c[0] - t.p[0]) : Math.hypot(c[0] - t.p[0], c[1] - t.p[1]);
            if (vertical ? (d < t.r + r + 0.8 && c[1] > hi[1] - wall * 2) : d < t.r + r + 0.8) return;
          }
          keys.push({ x: c[0], y: c[1], r });
        });
        const pins = [], sockets = [];
        for (const k of keys) {
          const [pin, socket] = keySolids(s, P.keyType, k.x, k.y, seam, k.r, P.clearance, +1);
          pins.push(pin); sockets.push(socket);
        }
        if (pins.length) {
          lower = s.t(lower.add(pins.length === 1 ? pins[0] : s.t(Manifold.union(pins))));
          upper = s.t(upper.subtract(sockets.length === 1 ? sockets[0] : s.t(Manifold.union(sockets))));
        }
      }
    }

    // --- bolt holes through both halves (rigid printed molds)
    if (P.bolts && P.make === 'direct') {
      const br = P.boltD / 2;
      if (br * 2 + 2 > wall) warnings.push({ code: 'bolts_omitted' });
      else {
        const inset = wall / 2;
        const mx = (lo[0] + hi[0]) / 2, my = (lo[1] + hi[1]) / 2;
        const pts = [[mx, lo[1] + inset], [lo[0] + inset, my], [hi[0] - inset, my]];
        if (!vertical) pts.push([mx, hi[1] - inset]);
        const holes = pts.map((p) => frustumZ(s, p[0], p[1], lo[2] - 1, hi[2] + 1, br, br));
        const all = s.t(Manifold.union(holes));
        lower = s.t(lower.subtract(all));
        upper = s.t(upper.subtract(all));
      }
    }
    return { lower, upper, lo, hi, seam, coreSolids };
  }

  /** Casting box (printed) for one cast mold half: outer box minus the half. `open` is -1/+1 along z. */
  function toolFor(s, body, lo, hi, open, P) {
    const bb = body.boundingBox();
    const tw = P.toolWall, tf = P.toolFloor;
    const min = [bb.min[0] - tw, bb.min[1] - tw, 0], max = [bb.max[0] + tw, bb.max[1] + tw, 0];
    if (open < 0) { min[2] = lo[2]; max[2] = bb.max[2] + tf; } else { min[2] = bb.min[2] - tf; max[2] = hi[2]; }
    return s.t(box(s, min, max).subtract(body));
  }

  function partRecord(m, id, role, up, extra = {}) {
    const bb = m.boundingBox();
    return {
      id, role, up, m,
      volume: m.volume(),
      size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]],
      center: [(bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2, (bb.min[2] + bb.max[2]) / 2],
      triangles: m.numTri(),
      ...extra,
    };
  }

  function genBlock2(P, progress) {
    const s = new Scope();
    const warnings = [];
    try {
      const frame = FRAMES[P.splitAxis] || FRAMES.x;
      const Mc = frame === FRAMES.z ? model : s.t(model.transform(mat4(frame.m)));
      const B = buildBlock2(s, Mc, P, frame, warnings, progress);
      const back = (m) => (frame === FRAMES.z ? m.translate([0, 0, 0]) : m.transform(mat4(frame.inv)));
      const nrm = applyDir(frame.inv, [0, 0, 1]);
      const neg = nrm.map((v) => -v);
      const parts = [], bodies = [];
      if (P.make === 'direct') {
        parts.push(partRecord(back(B.lower), 'A', 'half', nrm, { pull: neg }));
        parts.push(partRecord(back(B.upper), 'B', 'half', neg, { pull: nrm }));
      } else {
        progress && progress('tools', 0.8);
        const tl = toolFor(s, B.lower, B.lo, B.hi, -1, P);
        const tu = toolFor(s, B.upper, B.lo, B.hi, +1, P);
        parts.push(partRecord(back(tl), 'A', 'box', neg, { pull: nrm }));
        parts.push(partRecord(back(tu), 'B', 'box', nrm, { pull: neg }));
        bodies.push(partRecord(back(B.lower), 'A', 'cast', nrm, { pull: neg }));
        bodies.push(partRecord(back(B.upper), 'B', 'cast', neg, { pull: nrm }));
      }
      const axisName = P.splitAxis in AX ? P.splitAxis : 'x';
      const seamWorld = seamWorldPos(axisName, P.splitPos);
      // Faces touched by a core that was handed to the other half release with that half.
      const coreTest = B.coreSolids.length ? (pts) => {
        const side = new Int8Array(pts.length);
        const local = pts.map((p) => applyDir(frame.m, p));
        for (const c of B.coreSolids) {
          const wn = c.m.windingNumber(local);
          for (let i = 0; i < wn.length; i++) if (wn[i] !== 0 && side[i] === 0) side[i] = c.above ? 1 : -1;
        }
        return side;
      } : null;
      const uc = undercut(axisName, seamWorld, true, { coreTest });
      return { parts, bodies, warnings, undercut: uc, seam: { axis: axisName, pos: seamWorld } };
    } finally { s.dispose(); }
  }

  function genOpen1(P, progress) {
    const s = new Scope();
    const warnings = [];
    try {
      const bb = model.boundingBox();
      const wall = P.wall;
      const lo = [bb.min[0] - wall, bb.min[1] - wall, 0], hi = [bb.max[0] + wall, bb.max[1] + wall, bb.max[2] + wall];
      progress && progress('cavity', 0.2);
      // Sink the model a hair into the opening plane so the cavity is cleanly open.
      const sunk = s.t(model.translate([0, 0, -0.02]));
      const tanD = P.make === 'plaster' ? Math.tan(P.draft * Math.PI / 180) : 0;
      const eD = tanD * hi[2];
      const body = s.t((tanD > 0 ? taperBox(s, lo, hi, 0, hi[2], eD) : box(s, lo, hi)).subtract(sunk));
      const parts = [], bodies = [];
      // The whole mold lifts off upwards: every face has to be visible from above.
      const uc = undercut('z', -1e9, true, { openBase: true });
      if (P.make === 'direct') {
        parts.push(partRecord(body.translate([0, 0, 0]), 'A', 'open', [0, 0, -1], { pull: [0, 0, 1] }));
      } else {
        progress && progress('tools', 0.7);
        const tw = P.toolWall, tf = P.toolFloor;
        const outer = box(s, [lo[0] - tw - eD, lo[1] - tw - eD, -tf], [hi[0] + tw + eD, hi[1] + tw + eD, hi[2]]);
        parts.push(partRecord(outer.subtract(body), 'A', 'box', [0, 0, 1], { pull: [0, 0, -1] }));
        bodies.push(partRecord(body.translate([0, 0, 0]), 'A', 'cast', [0, 0, -1], { pull: [0, 0, 1] }));
      }
      return { parts, bodies, warnings, undercut: uc, seam: null };
    } finally { s.dispose(); }
  }

  function genShell(P, progress) {
    const s = new Scope();
    const warnings = [];
    try {
      const t = P.wall;
      const bb = model.boundingBox();
      const w = bb.max[0] - bb.min[0], d = bb.max[1] - bb.min[1];
      // --- optional pouring neck under the model (becomes the opening of the silicone mold)
      const foot = s.t(model.slice(Math.min(0.3, (bb.max[2] - bb.min[2]) * 0.02)));
      const proj = s.t(model.project());
      const footArea = foot.area(), projArea = proj.area() || 1;
      let neckOn = P.neck === 'on' || (P.neck === 'auto' && footArea < projArea * 0.12);
      let master = model;
      let zp = 0;
      let neckR = 0;
      if (neckOn) {
        const low = topPointOf({ vp: negZ(modelArrays.vp) }, 2); // lowest point via mirrored copy
        const lx = low[0], ly = low[1];
        neckR = (P.neckD > 0 ? P.neckD : clamp(Math.min(w, d) * 0.35, 6, 30)) / 2;
        zp = -t;
        const reach = Math.min((bb.max[2] - bb.min[2]) * 0.25, neckR * 1.2 + 2);
        const neck = frustumZ(s, lx, ly, zp, reach, neckR * 1.12, neckR);
        master = s.t(model.add(neck));
      }
      const fin = P.seamFin !== 'none';
      const gap = 0.6;
      progress && progress('offset', 0);
      const offs = offsetSurfaces(master, [t], P.quality, null, progress, 'offset');
      offs.forEach((o) => s.t(o));
      const O = s.t(offs[0].trimByPlane([0, 0, 1], zp));
      const ob = O.boundingBox();
      const jm = Math.max(P.jacketWall, 3);
      const jtop = Math.max(P.jacketWall, 5);
      const lo = [ob.min[0] - jm, ob.min[1] - jm, zp], hi = [ob.max[0] + jm, ob.max[1] + jm, ob.max[2] + jtop];
      progress && progress('cavity', 0.2);
      let jacket = s.t(box(s, lo, hi).subtract(O));

      // --- silicone pouring hole and vents through the jacket roof
      const marr = arraysOf(master);
      const tp = topPointOf(marr, 2);
      const r0 = Math.max(1.5, P.pourD / 2);
      const funnelR = P.funnelD > 0 ? P.funnelD / 2 : r0 + 3;
      const cuts = [channel(s, 'z', tp[0], tp[1], tp[2] + t * 0.5, hi[2], r0, r0 + 0.3, funnelR)];
      const taken = [{ p: tp, r: funnelR }];
      if (P.ventCount > 0 && P.ventD > 0) {
        const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
        const cands = localMaxima(marr, 2).filter((c) => c[2] > zp + (hi[2] - zp) * 0.35);
        for (const v of pickSpaced(cands, taken, Math.max(P.ventD * 5, 8), P.ventCount, d2)) {
          cuts.push(frustumZ(s, v[0], v[1], v[2] + t * 0.5, hi[2] + 0.01, P.ventD / 2, P.ventD / 2 + 0.2));
        }
      }
      jacket = s.t(jacket.subtract(s.t(Manifold.union(cuts))));

      // --- split the jacket along a vertical seam
      const axisName = P.splitAxis === 'y' ? 'y' : 'x';
      const ax = AX[axisName], oa = 1 - ax;
      const mc = (bb.min[ax] + bb.max[ax]) / 2, mh = (bb.max[ax] - bb.min[ax]) / 2;
      const seam = mc + clamp(P.splitPos, -1, 1) * mh * 0.9;
      const nrm = ax === 0 ? [1, 0, 0] : [0, 1, 0];
      const [pos0, neg0] = jacket.splitByPlane(nrm, seam);
      let jp = s.t(pos0), jn = s.t(neg0);
      if (jp.isEmpty() || jn.isEmpty()) throw new MoldError('seam_misses_model');

      // --- keys on the seam face, in the corners of the jacket cross-section
      if (P.keyType !== 'none') {
        const kr = clamp(jm * 0.32, 1.2, 4);
        const inset = jm / 2 + 0.2;
        const pts = [[lo[oa] + inset, zp + inset + 1], [hi[oa] - inset, zp + inset + 1], [lo[oa] + inset, hi[2] - inset], [hi[oa] - inset, hi[2] - inset]];
        const pins = [], sockets = [];
        pts.forEach((p, i) => {
          const r = i === 3 ? kr * 0.75 : kr;
          const c = ax === 0 ? [seam, p[0], p[1]] : [p[0], seam, p[1]];
          pins.push(s.t(s.t(Manifold.sphere(r, 28)).translate(c)));
          sockets.push(s.t(s.t(Manifold.sphere(r + P.clearance, 28)).translate(c)));
        });
        jn = s.t(jn.add(s.t(Manifold.union(pins))));
        jp = s.t(jp.subtract(s.t(Manifold.union(sockets))));
      }

      // --- seam fin: a thin blade that leaves a slit in the silicone so it opens like a clam
      if (fin) {
        const ft = 0.8;
        const smin = [lo[0], lo[1], zp + 0.01], smax = [hi[0], hi[1], ob.max[2] + 0.01];
        smin[ax] = seam - ft; smax[ax] = seam;
        if (P.seamFin === 'one') smin[oa] = (bb.min[oa] + bb.max[oa]) / 2;
        let blade = s.t(box(s, smin, smax).intersect(O));
        // Keep a small gap to the master: its outline in the seam plane, grown by `gap`, is cut out.
        const toZ = ax === 0 ? rotationTo([1, 0, 0]) : rotationTo([0, 1, 0]);
        const fromZ = ax === 0 ? rotationTo([-1, 0, 0]) : rotationTo([0, -1, 0]);
        const turned = s.t(master.transform(toZ));
        const outline = s.t(CrossSection.union([s.t(turned.slice(seam - 0.02)), s.t(turned.slice(seam - ft / 2)), s.t(turned.slice(seam - ft + 0.02))]));
        if (!outline.isEmpty()) {
          const grown = s.t(outline.offset(gap, 'Round'));
          const keepOut = s.t(s.t(s.t(Manifold.extrude(grown, ft + 0.4)).translate([0, 0, seam - ft - 0.2])).transform(fromZ));
          blade = s.t(blade.subtract(keepOut));
        }
        if (!blade.isEmpty()) jn = s.t(jn.add(blade));
      }

      // --- base plate with locating lip, master fused or plugged in
      const clr = P.clearance;
      const lip = 2.4, lipH = 3;
      const pmin = [lo[0] - clr - lip, lo[1] - clr - lip, zp - P.baseThick], pmax = [hi[0] + clr + lip, hi[1] + clr + lip, zp];
      let plate = box(s, pmin, pmax);
      const ring = s.t(box(s, [pmin[0], pmin[1], zp - 0.01], [pmax[0], pmax[1], zp + lipH])
        .subtract(box(s, [lo[0] - clr, lo[1] - clr, zp - 1], [hi[0] + clr, hi[1] + clr, zp + lipH + 1])));
      plate = s.t(plate.add(ring));
      const footCS = s.t(master.slice(zp + 0.03));
      const parts = [];
      const up = [0, 0, 1];
      if (footCS.isEmpty()) warnings.push({ code: 'no_footprint' });
      if (P.masterFused) {
        if (!footCS.isEmpty()) {
          const pad = s.t(s.t(Manifold.extrude(footCS, 0.56)).translate([0, 0, zp - 0.5]));
          plate = s.t(s.t(plate.add(pad)).add(master));
        } else plate = s.t(plate.add(master));
        parts.push(partRecord(plate.translate([0, 0, 0]), 'C', 'base_master', up, { pull: [0, 0, -1] }));
      } else {
        const plugH = Math.min(2, P.baseThick - 0.8);
        if (!footCS.isEmpty() && plugH > 0.4) {
          const hole = s.t(s.t(Manifold.extrude(s.t(footCS.offset(clr, 'Round')), plugH + 0.2)).translate([0, 0, zp - plugH - 0.2]));
          plate = s.t(plate.subtract(hole));
          const plug = s.t(s.t(Manifold.extrude(footCS, plugH + 0.05)).translate([0, 0, zp - plugH]));
          master = s.t(master.add(plug));
        }
        parts.push(partRecord(plate.translate([0, 0, 0]), 'C', 'base', up, { pull: [0, 0, -1] }));
        parts.push(partRecord(master.translate([0, 0, 0]), 'M', 'master', up, { pull: [0, 0, 0] }));
      }
      const upJ = fin ? up : null;
      parts.unshift(partRecord(jp.translate([0, 0, 0]), 'B', 'jacket', upJ || nrm.map((v) => -v), { pull: nrm }));
      parts.unshift(partRecord(jn.translate([0, 0, 0]), 'A', 'jacket', upJ || nrm, { pull: nrm.map((v) => -v) }));
      const silicone = s.t(O.subtract(master));
      const bodies = [partRecord(silicone.translate([0, 0, 0]), 'S', 'cast', up, { pull: [0, 0, 0] })];
      if (neckOn) warnings.push({ code: 'neck_added', d: neckR * 2 });
      return { parts, bodies, warnings, undercut: null, seam: { axis: axisName, pos: seam } };
    } finally { s.dispose(); }
  }

  function negZ(vp) {
    const out = new Float32Array(vp.length);
    for (let i = 0; i < vp.length; i += 3) { out[i] = vp[i]; out[i + 1] = vp[i + 1]; out[i + 2] = -vp[i + 2]; }
    return out;
  }

  // ------------------------------------------------------------------ generate
  function generate(params, progress) {
    if (!model) throw new MoldError('no_model');
    const P = { ...DEFAULT_PARAMS, ...params };
    P.wall = clamp(+P.wall || 0, 1, 80);
    P.clearance = clamp(+P.clearance || 0, 0, 2);
    P.draft = clamp(Number.isFinite(+P.draft) ? +P.draft : 3, 0, 15);
    P.toolWall = clamp(+P.toolWall || 2.4, 0.8, 10);
    P.toolFloor = clamp(+P.toolFloor || 2.4, 0.8, 10);
    P.jacketWall = clamp(+P.jacketWall || 4, 1.6, 20);
    P.baseThick = clamp(+P.baseThick || 3, 1.2, 15);
    if (P.type === 'shell') P.make = 'silicone';
    clearResult();
    let r;
    const t0 = Date.now();
    if (P.type === 'shell') r = genShell(P, progress);
    else if (P.type === 'open1') r = genOpen1(P, progress);
    else r = genBlock2(P, progress);
    progress && progress('mesh', 0.92);
    // Print layout: every part turned into its printing orientation, side by side on the bed.
    let cursor = 0;
    for (const p of r.parts) {
      const rot = rotationTo(p.up);
      const turned = rot ? p.m.transform(rot) : p.m;
      const bb = turned.boundingBox();
      const L = rot ? rot.slice() : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      L[12] = cursor - bb.min[0]; L[13] = -(bb.min[1] + bb.max[1]) / 2; L[14] = -bb.min[2];
      p.printSize = [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
      cursor += p.printSize[0] + 8;
      p.layout = L;
      if (rot) del(turned);
    }
    for (const p of r.parts) p.layout[12] -= (cursor - 8) / 2;
    result = { ...r, params: P };
    const castVolume = r.bodies.reduce((a, b) => a + b.volume, 0);
    const printVolume = r.parts.reduce((a, b) => a + b.volume, 0);
    if (P.wall < 2.5) r.warnings.push({ code: 'thin_wall' });
    if (P.type !== 'block2' && sourceInfo && sourceInfo.components > 1) {
      // Bodies that do not reach the base stay closed cavities in open and shell molds.
      const comps = model.decompose();
      let closed = 0;
      for (const c of comps) { if (c.boundingBox().min[2] > 0.1) closed++; del(c); }
      if (closed) r.warnings.push({ code: 'body_enclosed', n: closed });
    }
    if (r.undercut && r.undercut.fraction > 0.02 && (P.make !== 'silicone' || P.type === 'open1')) {
      r.warnings.push({ code: 'undercut', pct: Math.round(r.undercut.fraction * 100) });
    }
    const describe = (p, kind) => ({
      id: p.id, role: p.role, kind, volume: p.volume, size: p.size, center: p.center, triangles: p.triangles,
      up: p.up, pull: p.pull, layout: p.layout || null, printSize: p.printSize || p.size, mesh: displayMesh(p.m),
    });
    return {
      params: P,
      parts: r.parts.map((p) => describe(p, 'print')),
      bodies: r.bodies.map((p) => describe(p, 'cast')),
      warnings: r.warnings,
      seam: r.seam,
      undercut: r.undercut ? { fraction: r.undercut.fraction, flags: r.undercut.flags } : null,
      stats: {
        modelVolume: model.volume(),
        castVolume,
        printVolume,
        ms: Date.now() - t0,
      },
    };
  }

  // ------------------------------------------------------------------ export
  function rotationTo(up) {
    // Rotation (column-major 4x4) that turns `up` into +z, exact for axis-aligned vectors.
    const [x, y, z] = up;
    if (z > 0.9) return null;
    if (z < -0.9) return [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];           // 180° about x
    if (x > 0.9) return [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1];            // x -> z
    if (x < -0.9) return [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1];           // -x -> z
    if (y > 0.9) return [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];            // y -> z
    return [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];                         // -y -> z
  }

  /**
   * @param {{format:'3mf'|'stl-zip'|'stl', printOrient:boolean, ids?:string[], baseName?:string, names?:Record<string,string>}} opt
   * @returns {{fileName:string, mime:string, bytes:Uint8Array}}
   */
  function exportParts(opt) {
    if (!result) throw new MoldError('nothing_to_export');
    const s = new Scope();
    try {
      const base = (opt.baseName || (sourceInfo && sourceInfo.name) || 'mold').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'mold';
      const chosen = result.parts.filter((p) => !opt.ids || opt.ids.includes(p.id));
      if (!chosen.length) throw new MoldError('nothing_to_export');
      const out = chosen.map((p) => {
        let m = p.m;
        // Print orientation: parts lie side by side on the bed (3MF keeps the arrangement).
        if (opt.printOrient && p.layout) m = s.t(m.transform(p.layout));
        const mesh = m.getMesh();
        const label = (opt.names && opt.names[p.id]) || `part_${p.id}`;
        return { name: label, vertProperties: mesh.vertProperties, numProp: mesh.numProp, triVerts: mesh.triVerts };
      });
      const safe = (n) => n.replace(/[^\w.-]+/g, '_');
      if (opt.format === '3mf') {
        return { fileName: `${base}_mold.3mf`, mime: 'model/3mf', bytes: write3MF(out, base) };
      }
      if (opt.format === 'stl' && out.length === 1) {
        return { fileName: `${base}_${safe(out[0].name)}.stl`, mime: 'model/stl', bytes: writeSTL(out[0].vertProperties, out[0].numProp, out[0].triVerts, out[0].name) };
      }
      const files = {};
      for (const o of out) files[`${base}_${safe(o.name)}.stl`] = writeSTL(o.vertProperties, o.numProp, o.triVerts, o.name);
      return { fileName: `${base}_mold_stl.zip`, mime: 'application/zip', bytes: writeZip(files) };
    } finally { s.dispose(); }
  }

  // ------------------------------------------------------------------ demo models
  function demo(kind) {
    const s = new Scope();
    try {
      let m;
      if (kind === 'gem') {
        const pts = [];
        const ring = (r, z, n, off) => { for (let i = 0; i < n; i++) { const a = (i + off) / n * Math.PI * 2; pts.push([Math.cos(a) * r, Math.sin(a) * r, z]); } };
        ring(9, 0, 8, 0); ring(17, 12, 8, 0.5); ring(17, 16, 8, 0); ring(11, 26, 8, 0.5); pts.push([0, 0, 30]);
        m = s.t(Manifold.hull(pts));
      } else if (kind === 'heart') {
        const poly = [];
        for (let i = 0; i < 96; i++) {
          const a = i / 96 * Math.PI * 2;
          const x = 16 * Math.sin(a) ** 3;
          const y = 13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a);
          poly.push([x * 1.25, y * 1.25]);
        }
        poly.reverse();
        const cs = s.t(new CrossSection([poly]));
        const lower = s.t(Manifold.extrude(cs, 6));
        const upper = s.t(s.t(Manifold.extrude(cs, 7, 6, 0, 0.72)).translate([0, 0, 6]));
        m = s.t(lower.add(upper));
      } else {
        // Chess-pawn-like figure: a turned profile.
        const prof = [[0, 0], [13, 0], [13.5, 2], [12, 4.5], [8.5, 6], [6, 10], [4.6, 18], [4.2, 24], [7, 26], [7.4, 27.5], [5, 29], [4.4, 30]];
        for (let i = 0; i <= 14; i++) { const a = -Math.PI / 2 + 0.42 + i / 14 * (Math.PI - 0.42); prof.push([Math.cos(a) * 7.2, 36 + Math.sin(a) * 7.2]); }
        m = s.t(Manifold.revolve([prof], 72));
      }
      const mesh = m.getMesh();
      return { positions: new Float32Array(mesh.vertProperties), indices: new Uint32Array(mesh.triVerts), format: 'Demo', unitScale: 1 };
    } finally { s.dispose(); }
  }

  return {
    loadFile, loadMesh, setPlacement, generate, exportParts, suggestSeam, layFlat, demo,
    hasModel: () => !!model,
    modelState,
    _internals: { offsetSurfaces, arraysOf, get model() { return model; }, get result() { return result; } },
  };
}
