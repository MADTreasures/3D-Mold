// Mesh file import (STL binary/ASCII, OBJ, 3MF) and export (STL, 3MF, ZIP).
// Everything here is plain typed-array code so it runs in a Web Worker and in Node.
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';

const UNIT_TO_MM = {
  micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000,
};

/** @returns {{positions: Float32Array, indices: Uint32Array|null, format: string, unitScale: number, name?: string}} */
export function parseMeshFile(buffer, fileName = '') {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (bytes.length < 16) throw new MoldError('file_empty');
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (ext === '3mf' || isZip) return parse3MF(bytes);
  if (ext === 'obj') return parseOBJ(bytes);
  if (ext === 'stl' || ext === '') return parseSTL(bytes);
  // Unknown extension: sniff content.
  const head = asciiHead(bytes, 512);
  if (/^\s*solid\b/i.test(head) || looksLikeBinarySTL(bytes)) return parseSTL(bytes);
  if (/^\s*(#|v |vn |o |g |mtllib )/m.test(head)) return parseOBJ(bytes);
  throw new MoldError('file_unsupported');
}

export class MoldError extends Error {
  constructor(code, detail) {
    super(code + (detail ? ': ' + detail : ''));
    this.code = code;
    this.detail = detail;
  }
}

function asciiHead(bytes, n) {
  let s = '';
  const m = Math.min(n, bytes.length);
  for (let i = 0; i < m; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function looksLikeBinarySTL(bytes) {
  if (bytes.length < 84) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(80, true);
  return 84 + n * 50 === bytes.length;
}

// ---------------------------------------------------------------- STL
export function parseSTL(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 84) {
    const n = dv.getUint32(80, true);
    const expected = 84 + n * 50;
    // Exact size match, or a slightly padded/truncated binary file that does not look like text.
    const head = asciiHead(bytes, 256);
    const texty = /^\s*solid\b/i.test(head) && /facet|endsolid/i.test(asciiHead(bytes, 4096));
    if (n > 0 && (expected === bytes.length || (!texty && expected <= bytes.length + 2))) {
      const count = Math.min(n, Math.floor((bytes.length - 84) / 50));
      const positions = new Float32Array(count * 9);
      let o = 84;
      for (let i = 0, p = 0; i < count; i++, o += 50) {
        positions[p++] = dv.getFloat32(o + 12, true);
        positions[p++] = dv.getFloat32(o + 16, true);
        positions[p++] = dv.getFloat32(o + 20, true);
        positions[p++] = dv.getFloat32(o + 24, true);
        positions[p++] = dv.getFloat32(o + 28, true);
        positions[p++] = dv.getFloat32(o + 32, true);
        positions[p++] = dv.getFloat32(o + 36, true);
        positions[p++] = dv.getFloat32(o + 40, true);
        positions[p++] = dv.getFloat32(o + 44, true);
      }
      return { positions, indices: null, format: 'STL (binär)', unitScale: 1 };
    }
  }
  return parseAsciiSTL(bytes);
}

// Byte-level scanner: finds every "vertex" keyword and reads three numbers after it.
// Works on files larger than the maximum JS string length.
function parseAsciiSTL(bytes) {
  const n = bytes.length;
  let cap = 1 << 16;
  let out = new Float32Array(cap);
  let count = 0;
  const V = 118, E = 101, R = 114, T = 116, X = 120;
  let i = 0;
  while (i < n - 6) {
    const c = bytes[i] | 0x20;
    if (c === V && (bytes[i + 1] | 0x20) === E && (bytes[i + 2] | 0x20) === R && (bytes[i + 3] | 0x20) === T &&
        (bytes[i + 4] | 0x20) === E && (bytes[i + 5] | 0x20) === X) {
      i += 6;
      for (let k = 0; k < 3; k++) {
        while (i < n && (bytes[i] === 32 || bytes[i] === 9)) i++;
        const start = i;
        while (i < n && bytes[i] > 32) i++;
        let s = '';
        for (let j = start; j < i; j++) s += String.fromCharCode(bytes[j]);
        const v = parseFloat(s);
        if (count === cap) {
          cap *= 2;
          const grown = new Float32Array(cap);
          grown.set(out);
          out = grown;
        }
        out[count++] = Number.isFinite(v) ? v : 0;
      }
    } else {
      i++;
    }
  }
  const tri = Math.floor(count / 9);
  if (tri === 0) throw new MoldError('file_no_triangles');
  return { positions: out.slice(0, tri * 9), indices: null, format: 'STL (ASCII)', unitScale: 1 };
}

// ---------------------------------------------------------------- OBJ
export function parseOBJ(bytes) {
  const n = bytes.length;
  let vcap = 1 << 14, icap = 1 << 14;
  let verts = new Float32Array(vcap * 3);
  let idx = new Uint32Array(icap * 3);
  let nv = 0, nt = 0;
  const poly = [];
  const dec = new TextDecoder('utf-8');
  let lineStart = 0;
  while (lineStart < n) {
    let lineEnd = lineStart;
    while (lineEnd < n && bytes[lineEnd] !== 10) lineEnd++;
    let a = lineStart;
    while (a < lineEnd && (bytes[a] === 32 || bytes[a] === 9)) a++;
    const c0 = bytes[a], c1 = bytes[a + 1];
    if (c0 === 118 && (c1 === 32 || c1 === 9)) { // "v "
      const parts = dec.decode(bytes.subarray(a + 2, lineEnd)).trim().split(/\s+/);
      if (nv === vcap) { vcap *= 2; const g = new Float32Array(vcap * 3); g.set(verts); verts = g; }
      verts[nv * 3] = parseFloat(parts[0]) || 0;
      verts[nv * 3 + 1] = parseFloat(parts[1]) || 0;
      verts[nv * 3 + 2] = parseFloat(parts[2]) || 0;
      nv++;
    } else if (c0 === 102 && (c1 === 32 || c1 === 9)) { // "f "
      const parts = dec.decode(bytes.subarray(a + 2, lineEnd)).trim().split(/\s+/);
      poly.length = 0;
      for (const p of parts) {
        const vi = parseInt(p, 10);
        if (!Number.isFinite(vi) || vi === 0) continue;
        poly.push(vi > 0 ? vi - 1 : nv + vi);
      }
      for (let k = 1; k + 1 < poly.length; k++) {
        if (nt === icap) { icap *= 2; const g = new Uint32Array(icap * 3); g.set(idx); idx = g; }
        idx[nt * 3] = poly[0]; idx[nt * 3 + 1] = poly[k]; idx[nt * 3 + 2] = poly[k + 1];
        nt++;
      }
    }
    lineStart = lineEnd + 1;
  }
  if (nt === 0) throw new MoldError('file_no_triangles');
  // Drop triangles that reference missing vertices.
  let w = 0;
  for (let t = 0; t < nt; t++) {
    const i0 = idx[t * 3], i1 = idx[t * 3 + 1], i2 = idx[t * 3 + 2];
    if (i0 < nv && i1 < nv && i2 < nv) {
      idx[w * 3] = i0; idx[w * 3 + 1] = i1; idx[w * 3 + 2] = i2; w++;
    }
  }
  return { positions: verts.slice(0, nv * 3), indices: idx.slice(0, w * 3), format: 'OBJ', unitScale: 1 };
}

// ---------------------------------------------------------------- 3MF
function parseTransform(str) {
  // 3MF: "m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32", row-vector convention.
  if (!str) return null;
  const v = str.trim().split(/\s+/).map(Number);
  if (v.length !== 12 || v.some((x) => !Number.isFinite(x))) return null;
  return v;
}
function mulTransform(a, b) {
  // Apply a first, then b (row-vector convention): result = a * b.
  if (!a) return b;
  if (!b) return a;
  const r = new Array(12);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
  }
  for (let j = 0; j < 3; j++) {
    r[9 + j] = a[9] * b[j] + a[10] * b[3 + j] + a[11] * b[6 + j] + b[9 + j];
  }
  return r;
}

function attr(tagBody, name) {
  const re = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"');
  const m = re.exec(tagBody);
  return m ? m[1] : null;
}

function parse3MFModel(text, path, objects) {
  const info = { unit: 'millimeter', items: [] };
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  let cur = null;
  let verts = null, tris = null;
  while ((m = tagRe.exec(text))) {
    const closing = m[1] === '/';
    const name = m[2].includes(':') ? m[2].split(':').pop() : m[2];
    const body = m[3];
    if (closing) {
      if (name === 'object' && cur) {
        if (verts && tris) {
          cur.positions = new Float32Array(verts);
          cur.indices = new Uint32Array(tris);
        }
        objects.set(path + '#' + cur.id, cur);
        cur = null; verts = null; tris = null;
      }
      continue;
    }
    switch (name) {
      case 'model': {
        const u = attr(body, 'unit');
        if (u) info.unit = u;
        break;
      }
      case 'object':
        cur = { id: attr(body, 'id'), name: attr(body, 'name'), components: [], positions: null, indices: null };
        verts = []; tris = [];
        break;
      case 'vertex':
        if (verts) verts.push(+attr(body, 'x'), +attr(body, 'y'), +attr(body, 'z'));
        break;
      case 'triangle':
        if (tris) tris.push(+attr(body, 'v1'), +attr(body, 'v2'), +attr(body, 'v3'));
        break;
      case 'component':
        if (cur) {
          cur.components.push({
            objectid: attr(body, 'objectid'),
            path: attr(body, 'p:path') || attr(body, 'path'),
            transform: parseTransform(attr(body, 'transform')),
          });
        }
        break;
      case 'item':
        info.items.push({
          objectid: attr(body, 'objectid'),
          path: attr(body, 'p:path') || attr(body, 'path'),
          transform: parseTransform(attr(body, 'transform')),
        });
        break;
      default:
    }
  }
  return info;
}

export function parse3MF(bytes) {
  let files;
  try {
    files = unzipSync(bytes, { filter: (f) => /\.model$/i.test(f.name) });
  } catch (e) {
    throw new MoldError('file_corrupt', '3MF/ZIP');
  }
  const names = Object.keys(files);
  if (names.length === 0) throw new MoldError('file_no_triangles');
  const norm = (p) => '/' + p.replace(/^\/+/, '');
  const objects = new Map();
  const infos = new Map();
  for (const nm of names) {
    infos.set(norm(nm), parse3MFModel(strFromU8(files[nm]), norm(nm), objects));
  }
  // Root model: conventional path first, otherwise the one that has build items.
  let rootPath = [...infos.keys()].find((p) => /^\/3D\/3dmodel\.model$/i.test(p));
  if (!rootPath) rootPath = [...infos.keys()].find((p) => infos.get(p).items.length > 0) || [...infos.keys()][0];
  const root = infos.get(rootPath);
  const outPos = [];
  const outIdx = [];
  let vertBase = 0;
  const emit = (path, id, xf, depth) => {
    if (depth > 16) return;
    const obj = objects.get(path + '#' + id);
    if (!obj) return;
    if (obj.positions && obj.indices && obj.indices.length) {
      const p = obj.positions;
      const out = new Float32Array(p.length);
      if (xf) {
        for (let i = 0; i < p.length; i += 3) {
          const x = p[i], y = p[i + 1], z = p[i + 2];
          out[i] = x * xf[0] + y * xf[3] + z * xf[6] + xf[9];
          out[i + 1] = x * xf[1] + y * xf[4] + z * xf[7] + xf[10];
          out[i + 2] = x * xf[2] + y * xf[5] + z * xf[8] + xf[11];
        }
      } else {
        out.set(p);
      }
      // A mirroring transform flips the winding.
      let flip = false;
      if (xf) {
        const det = xf[0] * (xf[4] * xf[8] - xf[5] * xf[7]) - xf[1] * (xf[3] * xf[8] - xf[5] * xf[6]) +
          xf[2] * (xf[3] * xf[7] - xf[4] * xf[6]);
        flip = det < 0;
      }
      const idx = new Uint32Array(obj.indices.length);
      for (let i = 0; i < idx.length; i += 3) {
        idx[i] = obj.indices[i] + vertBase;
        idx[i + 1] = obj.indices[flip ? i + 2 : i + 1] + vertBase;
        idx[i + 2] = obj.indices[flip ? i + 1 : i + 2] + vertBase;
      }
      outPos.push(out);
      outIdx.push(idx);
      vertBase += p.length / 3;
    }
    for (const c of obj.components) {
      emit(c.path ? norm(c.path) : path, c.objectid, mulTransform(c.transform, xf), depth + 1);
    }
  };
  if (root.items.length) {
    for (const it of root.items) emit(it.path ? norm(it.path) : rootPath, it.objectid, it.transform, 0);
  } else {
    for (const key of objects.keys()) {
      const [p, id] = key.split('#');
      emit(p, id, null, 0);
    }
  }
  const nPos = outPos.reduce((s, a) => s + a.length, 0);
  const nIdx = outIdx.reduce((s, a) => s + a.length, 0);
  if (nIdx === 0) throw new MoldError('file_no_triangles');
  const positions = new Float32Array(nPos);
  const indices = new Uint32Array(nIdx);
  let po = 0, io = 0;
  for (const a of outPos) { positions.set(a, po); po += a.length; }
  for (const a of outIdx) { indices.set(a, io); io += a.length; }
  return { positions, indices, format: '3MF', unitScale: UNIT_TO_MM[root.unit] || 1 };
}

// ---------------------------------------------------------------- export
/** Binary STL from an indexed mesh (vertProperties with stride numProp, xyz first). */
export function writeSTL(vertProperties, numProp, triVerts, label = '3D-Mold') {
  const nTri = triVerts.length / 3;
  const buf = new ArrayBuffer(84 + nTri * 50);
  const dv = new DataView(buf);
  const header = strToU8(('3D-Mold ' + label).slice(0, 79));
  new Uint8Array(buf, 0, 80).set(header);
  dv.setUint32(80, nTri, true);
  let o = 84;
  const vp = vertProperties;
  for (let t = 0; t < nTri; t++) {
    const a = triVerts[t * 3] * numProp, b = triVerts[t * 3 + 1] * numProp, c = triVerts[t * 3 + 2] * numProp;
    const ax = vp[a], ay = vp[a + 1], az = vp[a + 2];
    const bx = vp[b], by = vp[b + 1], bz = vp[b + 2];
    const cx = vp[c], cy = vp[c + 1], cz = vp[c + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
    dv.setFloat32(o + 12, ax, true); dv.setFloat32(o + 16, ay, true); dv.setFloat32(o + 20, az, true);
    dv.setFloat32(o + 24, bx, true); dv.setFloat32(o + 28, by, true); dv.setFloat32(o + 32, bz, true);
    dv.setFloat32(o + 36, cx, true); dv.setFloat32(o + 40, cy, true); dv.setFloat32(o + 44, cz, true);
    o += 50;
  }
  return new Uint8Array(buf);
}

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}
function fmt(v) {
  // Up to 6 significant decimals, no exponent, no trailing zeros.
  const s = v.toFixed(5);
  return s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/**
 * 3MF with one object per part. parts: [{name, vertProperties, numProp, triVerts, color?}]
 * Parts keep their coordinates; each one becomes a separate build item.
 */
export function write3MF(parts, title = '3D-Mold') {
  const chunks = [];
  chunks.push('<?xml version="1.0" encoding="UTF-8"?>\n');
  chunks.push('<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n');
  chunks.push(` <metadata name="Title">${xmlEscape(title)}</metadata>\n`);
  chunks.push(' <metadata name="Application">3D-Mold</metadata>\n');
  chunks.push(' <resources>\n');
  parts.forEach((p, pi) => {
    chunks.push(`  <object id="${pi + 1}" name="${xmlEscape(p.name)}" type="model">\n   <mesh>\n    <vertices>\n`);
    const vp = p.vertProperties, np = p.numProp;
    let acc = [];
    for (let i = 0; i < vp.length; i += np) {
      acc.push(`     <vertex x="${fmt(vp[i])}" y="${fmt(vp[i + 1])}" z="${fmt(vp[i + 2])}"/>\n`);
      if (acc.length >= 4096) { chunks.push(acc.join('')); acc = []; }
    }
    chunks.push(acc.join('')); acc = [];
    chunks.push('    </vertices>\n    <triangles>\n');
    const tv = p.triVerts;
    for (let i = 0; i < tv.length; i += 3) {
      acc.push(`     <triangle v1="${tv[i]}" v2="${tv[i + 1]}" v3="${tv[i + 2]}"/>\n`);
      if (acc.length >= 4096) { chunks.push(acc.join('')); acc = []; }
    }
    chunks.push(acc.join(''));
    chunks.push('    </triangles>\n   </mesh>\n  </object>\n');
  });
  chunks.push(' </resources>\n <build>\n');
  parts.forEach((p, pi) => chunks.push(`  <item objectid="${pi + 1}"/>\n`));
  chunks.push(' </build>\n</model>\n');
  const model = strToU8(chunks.join(''));
  const contentTypes = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>');
  const rels = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>');
  return zipSync({
    '[Content_Types].xml': [contentTypes, { level: 0 }],
    '_rels/.rels': [rels, { level: 0 }],
    '3D/3dmodel.model': [model, { level: 4 }],
  });
}

/** files: {name: Uint8Array} */
export function writeZip(files, level = 3) {
  const entries = {};
  for (const [name, data] of Object.entries(files)) entries[name] = [data, { level }];
  return zipSync(entries);
}
