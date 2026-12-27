// Distance fields on a regular grid and watertight iso-surface extraction (marching tetrahedra).
// Used for offset surfaces (silicone wall around a model) and for repairing broken meshes.
import { TriBVH } from './bvh.js';

const SQRT3 = Math.sqrt(3);

/**
 * Samples the (signed) distance to a triangle mesh on a regular grid.
 * Values are exact close to each requested iso level; farther away they only keep the
 * correct side of every level, which is all the iso-surface extraction needs.
 *
 * @param {TriBVH} bvh
 * @param {{min:number[], max:number[]}} bounds region that must be covered
 * @param {number} h grid spacing
 * @param {{signed:boolean, levels:number[], onProgress?:(f:number)=>void, maxPoints?:number}} opt
 */
export function distanceGrid(bvh, bounds, h, opt) {
  const { signed, levels } = opt;
  const maxPoints = opt.maxPoints || 24e6;
  let sx = bounds.max[0] - bounds.min[0], sy = bounds.max[1] - bounds.min[1], sz = bounds.max[2] - bounds.min[2];
  // Respect the memory budget by coarsening the grid if needed.
  for (;;) {
    const n = (Math.ceil(sx / h) + 2) * (Math.ceil(sy / h) + 2) * (Math.ceil(sz / h) + 2);
    if (n <= maxPoints) break;
    h *= Math.cbrt(n / maxPoints) * 1.02;
  }
  const nx = Math.ceil(sx / h) + 2, ny = Math.ceil(sy / h) + 2, nz = Math.ceil(sz / h) + 2;
  const ox = bounds.min[0] - (nx - 1) * h / 2 + sx / 2;
  const oy = bounds.min[1] - (ny - 1) * h / 2 + sy / 2;
  const oz = bounds.min[2] - (nz - 1) * h / 2 + sz / 2;
  const values = new Float32Array(nx * ny * nz);
  const B = 4;
  const R = (B - 1) / 2 * h * SQRT3;
  const margin = h * SQRT3 * 1.05;
  const reach = R + margin;
  const nLev = levels.length;
  let maxAbs = 0;
  for (let q = 0; q < nLev; q++) maxAbs = Math.max(maxAbs, Math.abs(levels[q]));
  // Beyond this distance a block cannot touch any level, so the search can stop early.
  const D = maxAbs + reach + h;
  const D2 = D * D;
  const nbz = Math.ceil(nz / B);
  for (let bk = 0; bk < nbz; bk++) {
    const k0 = bk * B, k1 = Math.min(nz, k0 + B);
    for (let j0 = 0; j0 < ny; j0 += B) {
      const j1 = Math.min(ny, j0 + B);
      for (let i0 = 0; i0 < nx; i0 += B) {
        const i1 = Math.min(nx, i0 + B);
        const cxp = ox + (i0 + (B - 1) / 2) * h, cyp = oy + (j0 + (B - 1) / 2) * h, czp = oz + (k0 + (B - 1) / 2) * h;
        let sc;
        const dd = bvh.closest(cxp, cyp, czp, D2);
        if (bvh.hitTri < 0) {
          // Nothing nearby: the whole block lies on the same side as the sample just before it.
          // (The first block of a row is always outside: the grid is padded beyond the surface.)
          const before = i0 > 0 ? values[nx * (j0 + ny * k0) + i0 - 1] : 1;
          sc = signed && before < 0 ? -D : D;
        } else if (signed) {
          sc = bvh.signedDistance(cxp, cyp, czp, dd * 1.0001 + 1e-12);
        } else {
          sc = Math.sqrt(dd);
        }
        const ac = Math.abs(sc);
        let near = false;
        if (bvh.hitTri >= 0) for (let q = 0; q < nLev; q++) if (Math.abs(sc - levels[q]) <= reach) { near = true; break; }
        if (!near) {
          for (let k = k0; k < k1; k++) {
            for (let j = j0; j < j1; j++) {
              const row = nx * (j + ny * k);
              for (let i = i0; i < i1; i++) values[row + i] = sc;
            }
          }
          continue;
        }
        const pb = ac + R + 1e-6;
        const pb2 = pb * pb;
        for (let k = k0; k < k1; k++) {
          const pz = oz + k * h;
          for (let j = j0; j < j1; j++) {
            const py = oy + j * h;
            const row = nx * (j + ny * k);
            // Neighbouring samples differ by at most h: reuse the last distance as a search bound.
            let b2 = pb2;
            for (let i = i0; i < i1; i++) {
              const px = ox + i * h;
              const v = signed ? bvh.signedDistance(px, py, pz, b2) : Math.sqrt(bvh.closest(px, py, pz, b2));
              values[row + i] = v;
              const nb = Math.abs(v) + h * 1.001;
              b2 = Math.min(pb2, nb * nb);
            }
          }
        }
      }
    }
    if (opt.onProgress) opt.onProgress((bk + 1) / nbz);
  }
  return { nx, ny, nz, h, origin: [ox, oy, oz], values };
}

/**
 * Repairs samples that lie on the wrong side of `level`.
 *
 * The distance to a surface changes by at most the grid spacing between two neighbouring
 * samples. Neighbours on opposite sides of the level must therefore both be within one spacing
 * of it; a pair that is not has a sample with a wrong sign. That happens on repaired meshes,
 * where pseudo-normals fail on folded or degenerate patches, and one wrong sample far outside
 * is enough to leave a stray blob or to open the surface at the border of the grid.
 * Every suspect sample is computed again with an independent inside test; where that changes
 * its side, its neighbours are checked in turn.
 *
 * @param {{nx:number, ny:number, nz:number, h:number, origin:number[], values:Float32Array}} grid
 * @param {number} level
 * @param {(points:number[][]) => number[]} exact signed distance (negative inside) of each point
 * @returns {number} number of samples that changed sides
 */
export function fixSides(grid, level, exact) {
  const { nx, ny, nz, h, origin, values } = grid;
  const nxy = nx * ny;
  const lim = h * 1.02;
  const queued = new Uint8Array(nxy * nz);
  let queue = [];
  const push = (q) => { if (!queued[q]) { queued[q] = 1; queue.push(q); } };
  const suspect = (a, b) => {
    const wa = values[a] - level, wb = values[b] - level;
    return (wa < 0) !== (wb < 0) && Math.abs(wa) + Math.abs(wb) > lim;
  };
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const row = nx * j + nxy * k;
      const edge = j === 0 || k === 0 || j === ny - 1 || k === nz - 1;
      for (let i = 0; i < nx; i++) {
        const q = row + i;
        if (i + 1 < nx && suspect(q, q + 1)) { push(q); push(q + 1); }
        if (j + 1 < ny && suspect(q, q + nx)) { push(q); push(q + nx); }
        if (k + 1 < nz && suspect(q, q + nxy)) { push(q); push(q + nxy); }
        // The grid is padded beyond the surface: nothing on its border is inside.
        if ((edge || i === 0 || i === nx - 1) && values[q] < level) push(q);
      }
    }
  }
  let fixed = 0;
  while (queue.length) {
    const batch = queue;
    queue = [];
    const pts = batch.map((q) => [origin[0] + (q % nx) * h, origin[1] + (Math.floor(q / nx) % ny) * h, origin[2] + Math.floor(q / nxy) * h]);
    const vals = exact(pts);
    for (let t = 0; t < batch.length; t++) {
      const q = batch[t];
      const changed = (values[q] < level) !== (vals[t] < level);
      values[q] = vals[t];
      if (!changed) continue;
      fixed++;
      const i = q % nx, j = Math.floor(q / nx) % ny, k = Math.floor(q / nxy);
      if (i > 0 && suspect(q, q - 1)) push(q - 1);
      if (i + 1 < nx && suspect(q, q + 1)) push(q + 1);
      if (j > 0 && suspect(q, q - nx)) push(q - nx);
      if (j + 1 < ny && suspect(q, q + nx)) push(q + nx);
      if (k > 0 && suspect(q, q - nxy)) push(q - nxy);
      if (k + 1 < nz && suspect(q, q + nxy)) push(q + nxy);
    }
  }
  return fixed;
}

// Kuhn decomposition: six tetrahedra around the main diagonal 0-7 of each cell.
// Corner c has offsets (c & 1, (c >> 1) & 1, (c >> 2) & 1).
const TETS = [
  [0, 1, 3, 7], [0, 1, 5, 7], [0, 2, 3, 7], [0, 2, 6, 7], [0, 4, 5, 7], [0, 4, 6, 7],
];

/**
 * Extracts the iso-surface {value = level} as a closed, edge-manifold triangle mesh.
 * The region value < level is the inside. Grid border samples must be outside.
 * @returns {{positions: Float32Array, indices: Uint32Array}}
 */
export function isoSurface(grid, level) {
  const { nx, ny, nz, h, origin, values } = grid;
  const nxy = nx * ny;
  const cornerOff = new Int32Array(8);
  for (let c = 0; c < 8; c++) cornerOff[c] = (c & 1) + ((c >> 1) & 1) * nx + ((c >> 2) & 1) * nxy;
  let vcap = 1 << 16, icap = 1 << 17;
  let pos = new Float32Array(vcap * 3);
  let idx = new Uint32Array(icap * 3);
  let nv = 0, nt = 0;
  const cache = new Map();
  const f = new Float64Array(8);
  const tv = new Int32Array(4);

  const vertexOn = (base, bi, bj, bk, ca, cb) => {
    // Edge between corners ca and cb of the current cell (bits of one are a subset of the other).
    const lo = ca < cb ? ca : cb, hiC = ca < cb ? cb : ca;
    const key = (base + cornerOff[lo]) * 8 + (hiC ^ lo);
    let v = cache.get(key);
    if (v !== undefined) return v;
    const fa = f[lo], fb = f[hiC];
    let t = fa / (fa - fb);
    if (!(t > 0.02)) t = 0.02; else if (t > 0.98) t = 0.98;
    const ax = bi + (lo & 1), ay = bj + ((lo >> 1) & 1), az = bk + ((lo >> 2) & 1);
    const d = hiC ^ lo;
    if (nv === vcap) { vcap *= 2; const g = new Float32Array(vcap * 3); g.set(pos); pos = g; }
    pos[nv * 3] = origin[0] + (ax + t * (d & 1)) * h;
    pos[nv * 3 + 1] = origin[1] + (ay + t * ((d >> 1) & 1)) * h;
    pos[nv * 3 + 2] = origin[2] + (az + t * ((d >> 2) & 1)) * h;
    v = nv++;
    cache.set(key, v);
    return v;
  };
  const cxo = (c) => c & 1, cyo = (c) => (c >> 1) & 1, czo = (c) => (c >> 2) & 1;
  /**
   * Whether the triangle through the edges (a0,b0), (a1,b1), (a2,b2) faces the reference
   * direction (towards outside). The winding of a triangle does not depend on where along its
   * edges the vertices sit, so it is decided on the edge midpoints, in exact small integers.
   * Deciding it on the interpolated positions flips thin triangles of strongly warped quads,
   * which leaves the surface with inconsistent orientation.
   */
  const faces = (a0, b0, a1, b1, a2, b2, rx, ry, rz) => {
    const x0 = cxo(a0) + cxo(b0), y0 = cyo(a0) + cyo(b0), z0 = czo(a0) + czo(b0);
    const ux = cxo(a1) + cxo(b1) - x0, uy = cyo(a1) + cyo(b1) - y0, uz = czo(a1) + czo(b1) - z0;
    const vx = cxo(a2) + cxo(b2) - x0, vy = cyo(a2) + cyo(b2) - y0, vz = czo(a2) + czo(b2) - z0;
    return (uy * vz - uz * vy) * rx + (uz * vx - ux * vz) * ry + (ux * vy - uy * vx) * rz >= 0;
  };
  const emit = (a, b, c, keep) => {
    if (nt === icap) { icap *= 2; const g = new Uint32Array(icap * 3); g.set(idx); idx = g; }
    idx[nt * 3] = a;
    if (keep) { idx[nt * 3 + 1] = b; idx[nt * 3 + 2] = c; } else { idx[nt * 3 + 1] = c; idx[nt * 3 + 2] = b; }
    nt++;
  };

  for (let k = 0; k < nz - 1; k++) {
    for (let j = 0; j < ny - 1; j++) {
      const row = nx * j + nxy * k;
      for (let i = 0; i < nx - 1; i++) {
        const base = row + i;
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = values[base + cornerOff[c]] - level;
          f[c] = v;
          if (v < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        for (let ti = 0; ti < 6; ti++) {
          const T = TETS[ti];
          let nin = 0;
          let inside = 0;
          for (let q = 0; q < 4; q++) {
            if ((mask >> T[q]) & 1) { inside |= 1 << q; nin++; }
          }
          if (nin === 0 || nin === 4) continue;
          // Sort tet corners into inside-first order.
          let a = 0, b = 3;
          for (let q = 0; q < 4; q++) {
            if ((inside >> q) & 1) tv[a++] = T[q]; else tv[b--] = T[q];
          }
          if (nin === 1) {
            const p = tv[0], q1 = tv[1], q2 = tv[2], q3 = tv[3];
            const rx = cxo(q1) + cxo(q2) + cxo(q3) - 3 * cxo(p);
            const ry = cyo(q1) + cyo(q2) + cyo(q3) - 3 * cyo(p);
            const rz = czo(q1) + czo(q2) + czo(q3) - 3 * czo(p);
            emit(vertexOn(base, i, j, k, p, q1), vertexOn(base, i, j, k, p, q2), vertexOn(base, i, j, k, p, q3), faces(p, q1, p, q2, p, q3, rx, ry, rz));
          } else if (nin === 3) {
            const p = tv[3], q1 = tv[0], q2 = tv[1], q3 = tv[2];
            const rx = 3 * cxo(p) - cxo(q1) - cxo(q2) - cxo(q3);
            const ry = 3 * cyo(p) - cyo(q1) - cyo(q2) - cyo(q3);
            const rz = 3 * czo(p) - czo(q1) - czo(q2) - czo(q3);
            emit(vertexOn(base, i, j, k, p, q1), vertexOn(base, i, j, k, p, q2), vertexOn(base, i, j, k, p, q3), faces(p, q1, p, q2, p, q3, rx, ry, rz));
          } else {
            const p0 = tv[0], p1 = tv[1], q0 = tv[3], q1 = tv[2];
            const rx = cxo(q0) + cxo(q1) - cxo(p0) - cxo(p1);
            const ry = cyo(q0) + cyo(q1) - cyo(p0) - cyo(p1);
            const rz = czo(q0) + czo(q1) - czo(p0) - czo(p1);
            const v00 = vertexOn(base, i, j, k, p0, q0), v01 = vertexOn(base, i, j, k, p0, q1);
            const v11 = vertexOn(base, i, j, k, p1, q1), v10 = vertexOn(base, i, j, k, p1, q0);
            // Both halves of the quad share the winding of the loop v00, v01, v11, v10.
            const keep = faces(p0, q0, p0, q1, p1, q1, rx, ry, rz);
            emit(v00, v01, v11, keep);
            emit(v00, v11, v10, keep);
          }
        }
      }
    }
  }
  return { positions: pos.slice(0, nv * 3), indices: idx.slice(0, nt * 3) };
}

/** Picks a grid spacing for a model of the given bounding box diagonal and quality level (0..2). */
export function autoSpacing(diag, quality = 1, offset = Infinity) {
  const div = [70, 110, 170][quality] ?? 110;
  let h = Math.max(diag / div, [0.5, 0.35, 0.22][quality] ?? 0.35);
  // The offset surface must stay well resolved relative to the offset distance itself.
  if (Number.isFinite(offset)) h = Math.min(h, Math.max(offset / 2.5, 0.2));
  return h;
}

export { TriBVH };
