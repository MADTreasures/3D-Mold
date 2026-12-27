// Bounding volume hierarchy over triangles with exact closest-point queries and
// (optionally) angle-weighted pseudo-normals for a robust inside/outside sign.

const LEAF = 4;

export class TriBVH {
  /**
   * @param {Float32Array|Float64Array} positions xyz per vertex (stride = `stride`)
   * @param {Uint32Array} indices
   * @param {{stride?: number, signed?: boolean}} opt
   */
  constructor(positions, indices, opt = {}) {
    const stride = opt.stride || 3;
    const nT = indices.length / 3;
    this.nT = nT;
    // Flat copies of the triangle corners make the distance kernel cache friendly.
    const tri = new Float32Array(nT * 9);
    for (let t = 0; t < nT; t++) {
      for (let k = 0; k < 3; k++) {
        const v = indices[t * 3 + k] * stride;
        tri[t * 9 + k * 3] = positions[v];
        tri[t * 9 + k * 3 + 1] = positions[v + 1];
        tri[t * 9 + k * 3 + 2] = positions[v + 2];
      }
    }
    this.tri = tri;
    this._build();
    if (opt.signed) this._pseudoNormals(positions, indices, stride);
    this.stack = new Int32Array(128);
    // Result registers of the last query.
    this.hitTri = -1; this.hitFeature = 0; this.hx = 0; this.hy = 0; this.hz = 0;
  }

  _build() {
    const nT = this.nT, tri = this.tri;
    const cx = new Float32Array(nT), cy = new Float32Array(nT), cz = new Float32Array(nT);
    for (let t = 0; t < nT; t++) {
      const o = t * 9;
      cx[t] = (tri[o] + tri[o + 3] + tri[o + 6]) / 3;
      cy[t] = (tri[o + 1] + tri[o + 4] + tri[o + 7]) / 3;
      cz[t] = (tri[o + 2] + tri[o + 5] + tri[o + 8]) / 3;
    }
    const order = new Uint32Array(nT);
    for (let i = 0; i < nT; i++) order[i] = i;
    const maxNodes = Math.max(1, 2 * nT);
    const bmin = new Float32Array(maxNodes * 3), bmax = new Float32Array(maxNodes * 3);
    const left = new Int32Array(maxNodes), start = new Int32Array(maxNodes), count = new Int32Array(maxNodes);
    let nNodes = 1;
    const todo = [0, 0, nT];
    const cc = [cx, cy, cz];
    while (todo.length) {
      const e = todo.pop(), s = todo.pop(), node = todo.pop();
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = s; i < e; i++) {
        const t = order[i], o = t * 9;
        for (let k = 0; k < 9; k += 3) {
          const x = tri[o + k], y = tri[o + k + 1], z = tri[o + k + 2];
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
          if (z < z0) z0 = z; if (z > z1) z1 = z;
        }
        const a = cx[t], b = cy[t], c = cz[t];
        if (a < cx0) cx0 = a; if (a > cx1) cx1 = a;
        if (b < cy0) cy0 = b; if (b > cy1) cy1 = b;
        if (c < cz0) cz0 = c; if (c > cz1) cz1 = c;
      }
      bmin[node * 3] = x0; bmin[node * 3 + 1] = y0; bmin[node * 3 + 2] = z0;
      bmax[node * 3] = x1; bmax[node * 3 + 1] = y1; bmax[node * 3 + 2] = z1;
      const n = e - s;
      if (n <= LEAF) { left[node] = -1; start[node] = s; count[node] = n; continue; }
      const dx = cx1 - cx0, dy = cy1 - cy0, dz = cz1 - cz0;
      const axis = dx >= dy && dx >= dz ? 0 : (dy >= dz ? 1 : 2);
      const arr = cc[axis];
      const split = axis === 0 ? (cx0 + cx1) / 2 : axis === 1 ? (cy0 + cy1) / 2 : (cz0 + cz1) / 2;
      let i = s, j = e - 1;
      while (i <= j) {
        if (arr[order[i]] < split) i++;
        else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j--; }
      }
      let mid = i;
      if (mid === s || mid === e) mid = (s + e) >> 1;
      const l = nNodes; nNodes += 2;
      left[node] = l; start[node] = 0; count[node] = 0;
      todo.push(l, s, mid, l + 1, mid, e);
    }
    // Store the triangles in leaf order: neighbouring leaves then share cache lines.
    const sorted = new Float32Array(nT * 9);
    for (let i = 0; i < nT; i++) sorted.set(tri.subarray(order[i] * 9, order[i] * 9 + 9), i * 9);
    this.sorted = sorted;
    this.order = order;
    this.bmin = bmin.subarray(0, nNodes * 3);
    this.bmax = bmax.subarray(0, nNodes * 3);
    this.left = left.subarray(0, nNodes);
    this.start = start.subarray(0, nNodes);
    this.count = count.subarray(0, nNodes);
  }

  _pseudoNormals(positions, indices, stride) {
    const nT = this.nT, tri = this.tri;
    const nV = positions.length / stride;
    const faceN = new Float32Array(nT * 3);
    const vertN = new Float64Array(nV * 3);
    for (let t = 0; t < nT; t++) {
      const o = t * 9;
      const ax = tri[o], ay = tri[o + 1], az = tri[o + 2];
      const ux = tri[o + 3] - ax, uy = tri[o + 4] - ay, uz = tri[o + 5] - az;
      const vx = tri[o + 6] - ax, vy = tri[o + 7] - ay, vz = tri[o + 8] - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz);
      if (l > 0) { nx /= l; ny /= l; nz /= l; }
      faceN[t * 3] = nx; faceN[t * 3 + 1] = ny; faceN[t * 3 + 2] = nz;
      // Angle weights at the three corners.
      for (let k = 0; k < 3; k++) {
        const p = o + k * 3, q = o + ((k + 1) % 3) * 3, r = o + ((k + 2) % 3) * 3;
        const e1x = tri[q] - tri[p], e1y = tri[q + 1] - tri[p + 1], e1z = tri[q + 2] - tri[p + 2];
        const e2x = tri[r] - tri[p], e2y = tri[r + 1] - tri[p + 1], e2z = tri[r + 2] - tri[p + 2];
        const l1 = Math.hypot(e1x, e1y, e1z), l2 = Math.hypot(e2x, e2y, e2z);
        let ang = 0;
        if (l1 > 0 && l2 > 0) {
          let c = (e1x * e2x + e1y * e2y + e1z * e2z) / (l1 * l2);
          c = c > 1 ? 1 : c < -1 ? -1 : c;
          ang = Math.acos(c);
        }
        const v = indices[t * 3 + k] * 3;
        vertN[v] += nx * ang; vertN[v + 1] += ny * ang; vertN[v + 2] += nz * ang;
      }
    }
    // Edge pseudo-normal = sum of the two adjacent face normals.
    const edgeN = new Float32Array(nT * 9);
    const open = new Map();
    for (let t = 0; t < nT; t++) {
      for (let e = 0; e < 3; e++) {
        const a = indices[t * 3 + e], b = indices[t * 3 + (e + 1) % 3];
        const key = a < b ? a * nV + b : b * nV + a;
        const slot = t * 3 + e;
        edgeN[slot * 3] += faceN[t * 3]; edgeN[slot * 3 + 1] += faceN[t * 3 + 1]; edgeN[slot * 3 + 2] += faceN[t * 3 + 2];
        const other = open.get(key);
        if (other === undefined) open.set(key, slot);
        else {
          const ot = (other / 3) | 0;
          edgeN[slot * 3] += faceN[ot * 3]; edgeN[slot * 3 + 1] += faceN[ot * 3 + 1]; edgeN[slot * 3 + 2] += faceN[ot * 3 + 2];
          edgeN[other * 3] += faceN[t * 3]; edgeN[other * 3 + 1] += faceN[t * 3 + 1]; edgeN[other * 3 + 2] += faceN[t * 3 + 2];
          open.delete(key);
        }
      }
    }
    this.faceN = faceN;
    this.edgeN = edgeN;
    this.vertN = vertN;
    this.indices = indices;
  }

  /**
   * Squared distance from p to the closest triangle, capped at maxDistSq.
   * Returns maxDistSq (and hitTri = -1) when nothing is closer.
   */
  closest(px, py, pz, maxDistSq) {
    const { order, bmin, bmax, left, start, count, stack } = this;
    const tri = this.sorted;
    let best = maxDistSq;
    let bt = -1, bf = 0, bx = 0, by = 0, bz = 0;
    let sp = 0;
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp];
      const n3 = node * 3;
      let d = 0, v;
      v = bmin[n3] - px; if (v > 0) d += v * v; else { v = px - bmax[n3]; if (v > 0) d += v * v; }
      v = bmin[n3 + 1] - py; if (v > 0) d += v * v; else { v = py - bmax[n3 + 1]; if (v > 0) d += v * v; }
      v = bmin[n3 + 2] - pz; if (v > 0) d += v * v; else { v = pz - bmax[n3 + 2]; if (v > 0) d += v * v; }
      if (d >= best) continue;
      const l = left[node];
      if (l >= 0) {
        // Visit the nearer child first (push the farther one first).
        const a3 = l * 3, b3 = a3 + 3;
        let da = 0, db = 0;
        v = bmin[a3] - px; if (v > 0) da += v * v; else { v = px - bmax[a3]; if (v > 0) da += v * v; }
        v = bmin[a3 + 1] - py; if (v > 0) da += v * v; else { v = py - bmax[a3 + 1]; if (v > 0) da += v * v; }
        v = bmin[a3 + 2] - pz; if (v > 0) da += v * v; else { v = pz - bmax[a3 + 2]; if (v > 0) da += v * v; }
        v = bmin[b3] - px; if (v > 0) db += v * v; else { v = px - bmax[b3]; if (v > 0) db += v * v; }
        v = bmin[b3 + 1] - py; if (v > 0) db += v * v; else { v = py - bmax[b3 + 1]; if (v > 0) db += v * v; }
        v = bmin[b3 + 2] - pz; if (v > 0) db += v * v; else { v = pz - bmax[b3 + 2]; if (v > 0) db += v * v; }
        if (da < db) {
          if (db < best) stack[sp++] = l + 1;
          if (da < best) stack[sp++] = l;
        } else {
          if (da < best) stack[sp++] = l;
          if (db < best) stack[sp++] = l + 1;
        }
        continue;
      }
      const s = start[node], e = s + count[node];
      for (let i = s; i < e; i++) {
        const o = i * 9;
        const ax = tri[o], ay = tri[o + 1], az = tri[o + 2];
        const abx = tri[o + 3] - ax, aby = tri[o + 4] - ay, abz = tri[o + 5] - az;
        const acx = tri[o + 6] - ax, acy = tri[o + 7] - ay, acz = tri[o + 8] - az;
        const apx = px - ax, apy = py - ay, apz = pz - az;
        const d1 = abx * apx + aby * apy + abz * apz;
        const d2 = acx * apx + acy * apy + acz * apz;
        let qx, qy, qz, f;
        if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; f = 1; } else {
          const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
          const d3 = abx * bpx + aby * bpy + abz * bpz;
          const d4 = acx * bpx + acy * bpy + acz * bpz;
          if (d3 >= 0 && d4 <= d3) { qx = ax + abx; qy = ay + aby; qz = az + abz; f = 2; } else {
            const vc = d1 * d4 - d3 * d2;
            if (vc <= 0 && d1 >= 0 && d3 <= 0) {
              const w = d1 / (d1 - d3);
              qx = ax + w * abx; qy = ay + w * aby; qz = az + w * abz; f = 4;
            } else {
              const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
              const d5 = abx * cpx + aby * cpy + abz * cpz;
              const d6 = acx * cpx + acy * cpy + acz * cpz;
              if (d6 >= 0 && d5 <= d6) { qx = ax + acx; qy = ay + acy; qz = az + acz; f = 3; } else {
                const vb = d5 * d2 - d1 * d6;
                if (vb <= 0 && d2 >= 0 && d6 <= 0) {
                  const w = d2 / (d2 - d6);
                  qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz; f = 6;
                } else {
                  const va = d3 * d6 - d5 * d4;
                  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                    qx = ax + abx + w * (acx - abx); qy = ay + aby + w * (acy - aby); qz = az + abz + w * (acz - abz); f = 5;
                  } else {
                    const den = 1 / (va + vb + vc);
                    const vv = vb * den, ww = vc * den;
                    qx = ax + abx * vv + acx * ww; qy = ay + aby * vv + acy * ww; qz = az + abz * vv + acz * ww; f = 0;
                  }
                }
              }
            }
          }
        }
        const ex = px - qx, ey = py - qy, ez = pz - qz;
        const dd = ex * ex + ey * ey + ez * ez;
        if (dd < best) { best = dd; bt = i; bf = f; bx = qx; by = qy; bz = qz; }
      }
    }
    this.hitTri = bt >= 0 ? order[bt] : -1; this.hitFeature = bf; this.hx = bx; this.hy = by; this.hz = bz;
    return best;
  }

  /** Signed distance (negative inside). Requires `signed: true`. boundSq is an upper bound on the squared distance. */
  signedDistance(px, py, pz, boundSq = Infinity) {
    const dd = this.closest(px, py, pz, boundSq);
    const t = this.hitTri;
    if (t < 0) return Math.sqrt(dd);
    const f = this.hitFeature;
    let nx, ny, nz;
    if (f === 0) {
      nx = this.faceN[t * 3]; ny = this.faceN[t * 3 + 1]; nz = this.faceN[t * 3 + 2];
    } else if (f <= 3) {
      const v = this.indices[t * 3 + f - 1] * 3;
      nx = this.vertN[v]; ny = this.vertN[v + 1]; nz = this.vertN[v + 2];
    } else {
      const s = (t * 3 + f - 4) * 3;
      nx = this.edgeN[s]; ny = this.edgeN[s + 1]; nz = this.edgeN[s + 2];
    }
    const dot = (px - this.hx) * nx + (py - this.hy) * ny + (pz - this.hz) * nz;
    const d = Math.sqrt(dd);
    return dot < 0 ? -d : d;
  }
}
