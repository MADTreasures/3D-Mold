// Vertex welding, clean-up and winding repair for raw triangle soups.

export function bboxOf(positions, stride = 3) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += stride) {
    for (let k = 0; k < 3; k++) {
      const v = positions[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  return { min, max };
}

/**
 * Welds coincident vertices and removes degenerate triangles.
 * Input: positions (xyz...) with optional index buffer. Non-finite vertices are dropped.
 * @returns {{positions: Float32Array, indices: Uint32Array, removedDegenerate: number}}
 */
export function weldMesh(positions, indices, tolerance) {
  const nIn = positions.length / 3;
  const bb = bboxOf(positions);
  for (let k = 0; k < 3; k++) {
    if (!Number.isFinite(bb.min[k]) || !Number.isFinite(bb.max[k])) {
      // Recompute ignoring non-finite values.
      bb.min[k] = Infinity; bb.max[k] = -Infinity;
      for (let i = k; i < positions.length; i += 3) {
        const v = positions[i];
        if (Number.isFinite(v)) { if (v < bb.min[k]) bb.min[k] = v; if (v > bb.max[k]) bb.max[k] = v; }
      }
    }
  }
  const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]) || 1;
  const tol = tolerance > 0 ? tolerance : Math.max(diag * 2e-6, 1e-9);
  const inv = 1 / tol;
  // Open addressing hash table over quantised coordinates.
  let capBits = 4;
  while ((1 << capBits) < nIn * 2) capBits++;
  const cap = 1 << capBits, mask = cap - 1;
  const table = new Int32Array(cap).fill(-1);
  const qx = new Int32Array(nIn), qy = new Int32Array(nIn), qz = new Int32Array(nIn);
  const remap = new Uint32Array(nIn);
  const outPos = new Float32Array(nIn * 3);
  let nOut = 0;
  const INVALID = 0xffffffff;
  for (let i = 0; i < nIn; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { remap[i] = INVALID; continue; }
    const ix = Math.round((x - bb.min[0]) * inv) | 0;
    const iy = Math.round((y - bb.min[1]) * inv) | 0;
    const iz = Math.round((z - bb.min[2]) * inv) | 0;
    let h = (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) & mask;
    for (;;) {
      const j = table[h];
      if (j < 0) {
        table[h] = nOut;
        qx[nOut] = ix; qy[nOut] = iy; qz[nOut] = iz;
        outPos[nOut * 3] = x; outPos[nOut * 3 + 1] = y; outPos[nOut * 3 + 2] = z;
        remap[i] = nOut++;
        break;
      }
      if (qx[j] === ix && qy[j] === iy && qz[j] === iz) { remap[i] = j; break; }
      h = (h + 1) & mask;
    }
  }
  const nTriIn = indices ? indices.length / 3 : nIn / 3;
  const outIdx = new Uint32Array(Math.floor(nTriIn) * 3);
  let w = 0, removed = 0;
  for (let t = 0; t < Math.floor(nTriIn); t++) {
    const a = remap[indices ? indices[t * 3] : t * 3];
    const b = remap[indices ? indices[t * 3 + 1] : t * 3 + 1];
    const c = remap[indices ? indices[t * 3 + 2] : t * 3 + 2];
    if (a === INVALID || b === INVALID || c === INVALID || a === b || b === c || a === c) { removed++; continue; }
    outIdx[w++] = a; outIdx[w++] = b; outIdx[w++] = c;
  }
  return { positions: outPos.slice(0, nOut * 3), indices: outIdx.slice(0, w), removedDegenerate: removed };
}

/**
 * Edge statistics of an indexed mesh.
 * boundary: edges used by one triangle; nonManifold: used by more than two;
 * misoriented: used by two triangles with the same direction.
 */
export function edgeStats(indices, nVerts) {
  const m = new Map();
  const nT = indices.length / 3;
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e], b = indices[t * 3 + (e + 1) % 3];
      const fwd = a < b;
      const key = fwd ? a * nVerts + b : b * nVerts + a;
      // Pack counts: forward uses in low 16 bits, backward uses in high bits.
      const cur = m.get(key) || 0;
      m.set(key, cur + (fwd ? 1 : 65536));
    }
  }
  let boundary = 0, nonManifold = 0, misoriented = 0;
  for (const v of m.values()) {
    const f = v & 0xffff, b = v >>> 16;
    const n = f + b;
    if (n === 1) boundary++;
    else if (n > 2) nonManifold++;
    else if (f !== 1 || b !== 1) misoriented++;
  }
  return { edges: m.size, boundary, nonManifold, misoriented };
}

/**
 * Makes triangle winding consistent across each connected patch (flood fill over shared edges)
 * and flips whole shells whose signed volume is negative. Returns a new index buffer.
 */
export function fixWinding(positions, indices) {
  const nT = indices.length / 3;
  const nV = positions.length / 3;
  const out = new Uint32Array(indices);
  // Edge -> up to two triangles (only edges with exactly two users propagate).
  const first = new Map();
  const nbr = new Int32Array(nT * 3).fill(-1);
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const a = out[t * 3 + e], b = out[t * 3 + (e + 1) % 3];
      const key = a < b ? a * nV + b : b * nV + a;
      const prev = first.get(key);
      if (prev === undefined) first.set(key, t * 3 + e);
      else if (prev >= 0) {
        nbr[t * 3 + e] = prev;
        nbr[prev] = t * 3 + e;
        first.set(key, -1);
      } else {
        // Third user of the edge: break the pairing so it does not propagate.
        first.set(key, -2);
      }
    }
  }
  const visited = new Uint8Array(nT);
  const stack = [];
  const shellOf = new Int32Array(nT);
  let nShell = 0;
  const shellVol = [];
  for (let s = 0; s < nT; s++) {
    if (visited[s]) continue;
    visited[s] = 1;
    stack.push(s);
    let vol = 0;
    while (stack.length) {
      const t = stack.pop();
      shellOf[t] = nShell;
      const a = out[t * 3] * 3, b = out[t * 3 + 1] * 3, c = out[t * 3 + 2] * 3;
      vol += (positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1]) -
        positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c]) +
        positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c])) / 6;
      for (let e = 0; e < 3; e++) {
        const o = nbr[t * 3 + e];
        if (o < 0) continue;
        const u = (o / 3) | 0;
        if (visited[u]) continue;
        const oe = o - u * 3;
        // Consistent orientation means the shared edge runs in opposite directions.
        const a0 = out[t * 3 + e], b0 = out[t * 3 + (e + 1) % 3];
        const a1 = out[u * 3 + oe], b1 = out[u * 3 + (oe + 1) % 3];
        if (a0 === a1 && b0 === b1) {
          const tmp = out[u * 3 + 1]; out[u * 3 + 1] = out[u * 3 + 2]; out[u * 3 + 2] = tmp;
          // Neighbour slots of u follow its vertices: edges 0<->2 swap, edge 1 stays.
          const n0 = nbr[u * 3], n2 = nbr[u * 3 + 2];
          nbr[u * 3] = n2; nbr[u * 3 + 2] = n0;
          if (n2 >= 0) nbr[n2] = u * 3;
          if (n0 >= 0) nbr[n0] = u * 3 + 2;
        }
        visited[u] = 1;
        stack.push(u);
      }
    }
    shellVol.push(vol);
    nShell++;
  }
  for (let t = 0; t < nT; t++) {
    if (shellVol[shellOf[t]] < 0) {
      const tmp = out[t * 3 + 1]; out[t * 3 + 1] = out[t * 3 + 2]; out[t * 3 + 2] = tmp;
    }
  }
  return out;
}

/**
 * Splits an edge-manifold mesh into shells and drops those with negative signed volume
 * (inner voids of a marching result). Returns a new index buffer.
 */
export function dropNegativeShells(positions, indices) {
  const nT = indices.length / 3;
  const nV = positions.length / 3;
  // Union-find over vertices.
  const parent = new Uint32Array(nV);
  for (let i = 0; i < nV; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  for (let t = 0; t < nT; t++) {
    const a = find(indices[t * 3]), b = find(indices[t * 3 + 1]), c = find(indices[t * 3 + 2]);
    if (a !== b) parent[b] = a;
    const a2 = find(a), c2 = find(c);
    if (a2 !== c2) parent[c2] = a2;
  }
  const vol = new Map();
  for (let t = 0; t < nT; t++) {
    const r = find(indices[t * 3]);
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const v = (positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1]) -
      positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c]) +
      positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c])) / 6;
    vol.set(r, (vol.get(r) || 0) + v);
  }
  const out = new Uint32Array(indices.length);
  let w = 0;
  for (let t = 0; t < nT; t++) {
    if (vol.get(find(indices[t * 3])) > 0) {
      out[w++] = indices[t * 3]; out[w++] = indices[t * 3 + 1]; out[w++] = indices[t * 3 + 2];
    }
  }
  return out.slice(0, w);
}

/**
 * Closes holes: every loop of boundary edges gets a fan of triangles around its centroid.
 * Expects consistently wound triangles. Returns new buffers and the number of filled loops.
 */
export function fillHoles(positions, indices, maxLoop = 20000) {
  const nV = positions.length / 3;
  const nT = indices.length / 3;
  const uses = new Map();
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e], b = indices[t * 3 + (e + 1) % 3];
      const key = a < b ? a * nV + b : b * nV + a;
      uses.set(key, (uses.get(key) || 0) + 1);
    }
  }
  // The hole boundary runs against the direction of the existing half-edge.
  const next = new Map();
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const a = indices[t * 3 + e], b = indices[t * 3 + (e + 1) % 3];
      const key = a < b ? a * nV + b : b * nV + a;
      if (uses.get(key) === 1 && !next.has(b)) next.set(b, a);
    }
  }
  if (next.size === 0) return { positions, indices, filled: 0 };
  const extraPos = [];
  const extraIdx = [];
  const done = new Set();
  let filled = 0;
  for (const start of next.keys()) {
    if (done.has(start)) continue;
    const loop = [];
    let v = start;
    let closed = false;
    while (loop.length <= maxLoop) {
      if (done.has(v)) { closed = v === start && loop.length >= 3; break; }
      done.add(v);
      loop.push(v);
      const n = next.get(v);
      if (n === undefined) break;
      v = n;
    }
    if (!closed) continue;
    if (loop.length === 3) {
      extraIdx.push(loop[0], loop[1], loop[2]);
    } else {
      let cx = 0, cy = 0, cz = 0;
      for (const q of loop) { cx += positions[q * 3]; cy += positions[q * 3 + 1]; cz += positions[q * 3 + 2]; }
      const c = nV + extraPos.length / 3;
      extraPos.push(cx / loop.length, cy / loop.length, cz / loop.length);
      for (let i = 0; i < loop.length; i++) extraIdx.push(loop[i], loop[(i + 1) % loop.length], c);
    }
    filled++;
  }
  if (!filled) return { positions, indices, filled: 0 };
  const pos = new Float32Array(positions.length + extraPos.length);
  pos.set(positions); pos.set(extraPos, positions.length);
  const idx = new Uint32Array(indices.length + extraIdx.length);
  idx.set(indices); idx.set(extraIdx, indices.length);
  return { positions: pos, indices: idx, filled };
}
