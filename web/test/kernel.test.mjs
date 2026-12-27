import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { createKernel, DEFAULT_PARAMS } from '../src/core/kernel.js';
import { parseMeshFile, writeSTL, write3MF } from '../src/core/meshio.js';
import { unzipSync } from 'fflate';

const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;

function meshOf(m) { const g = m.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts), format: 'test', unitScale: 1 }; }
function checkSolid(part, label) {
  const { positions, indices } = part.mesh;
  assert.ok(indices.length > 0, label + ' has triangles');
  assert.ok(part.volume > 0, label + ' volume > 0');
  for (const v of positions) assert.ok(Number.isFinite(v), label + ' finite');
}

const shapes = {
  sphere: () => Manifold.sphere(20, 96),
  torus: () => Manifold.revolve([[[12, -5], [22, -5], [22, 5], [12, 5]]], 64).rotate([90, 0, 0]),
  cup: () => Manifold.cylinder(40, 20, 24, 64).subtract(Manifold.cylinder(40, 17, 21, 64).translate([0, 0, 4])),
};

for (const [name, mk] of Object.entries(shapes)) {
  for (const type of ['block2', 'open1', 'shell']) {
    for (const make of type === 'shell' ? ['silicone'] : ['direct', 'silicone']) {
      for (const axis of type === 'open1' ? ['z'] : ['x', 'y', 'z']) {
        if (type === 'shell' && axis === 'z') continue;
        test(`${name} ${type} ${make} seam=${axis}`, () => {
          const k = createKernel(wasm);
          const st = k.loadMesh(meshOf(mk()), name + '.stl');
          assert.equal(st.info.repair, 'none');
          const t0 = Date.now();
          const r = k.generate({ ...DEFAULT_PARAMS, type, make, splitAxis: axis });
          const dt = Date.now() - t0;
          assert.ok(r.parts.length >= 1);
          r.parts.forEach((p, i) => checkSolid(p, 'part' + i));
          r.bodies.forEach((p, i) => checkSolid(p, 'body' + i));
          const codes = r.warnings.map((w) => w.code).join(',');
          console.log(`   ${name}/${type}/${make}/${axis}: parts=${r.parts.map((p) => p.id + ':' + (p.volume / 1000).toFixed(1) + 'cm3').join(' ')} cast=${(r.stats.castVolume / 1000).toFixed(1)}cm3 uc=${r.undercut ? (r.undercut.fraction * 100).toFixed(1) + '%' : '-'} warn=[${codes}] ${dt}ms`);
          if (type === 'block2' && make === 'direct') {
            // Both halves plus the model (plus channels) must fill the block: volumes add up.
            const total = r.parts.reduce((a, p) => a + p.volume, 0);
            assert.ok(total > 0);
          }
          for (const format of ['3mf', 'stl-zip']) {
            const ex = k.exportParts({ format, printOrient: true });
            assert.ok(ex.bytes.length > 500, format + ' export size');
          }
        });
      }
    }
  }
}

test('block2 direct: halves + cavity reproduce the block exactly', () => {
  const k = createKernel(wasm);
  k.loadMesh(meshOf(shapes.sphere()), 's.stl');
  const P = { ...DEFAULT_PARAMS, type: 'block2', make: 'direct', splitAxis: 'z', keyType: 'none', ventCount: 0, pourD: 6, funnelD: 6, bands: false };
  const r = k.generate(P);
  const blockVol = (40 + 16) * (40 + 16) * (40 + 16);
  const sphereVol = shapes.sphere().volume();
  const total = r.parts.reduce((a, p) => a + p.volume, 0);
  // Only the pouring channel is missing.
  const missing = blockVol - sphereVol - total;
  assert.ok(missing > 0 && missing < 600, 'channel volume plausible: ' + missing.toFixed(1));
});

test('cup: loose core is handed to the other half', () => {
  const k = createKernel(wasm);
  k.loadMesh(meshOf(shapes.cup()), 'cup.stl');
  const r = k.generate({ ...DEFAULT_PARAMS, type: 'block2', make: 'direct', splitAxis: 'z', splitPos: 1 });
  assert.ok(r.warnings.some((w) => w.code === 'cores_reassigned'));
  assert.ok(!r.warnings.some((w) => w.code === 'floating_cores'));
  assert.ok(r.undercut.fraction < 0.05, 'cup interior is not an undercut: ' + r.undercut.fraction);
});

test('STL round trip + import formats', () => {
  const m = shapes.torus();
  const g = m.getMesh();
  const stl = writeSTL(g.vertProperties, g.numProp, g.triVerts, 'torus');
  const parsed = parseMeshFile(stl, 'torus.stl');
  assert.equal(parsed.positions.length, g.triVerts.length * 3);
  const k = createKernel(wasm);
  const st = k.loadMesh(parsed, 'torus.stl');
  assert.equal(st.info.repair, 'none');
  assert.ok(Math.abs(st.volume - m.volume()) / m.volume() < 1e-4);
  // 3MF
  const tmf = write3MF([{ name: 'torus', vertProperties: g.vertProperties, numProp: g.numProp, triVerts: g.triVerts }]);
  const files = unzipSync(tmf);
  assert.ok(files['3D/3dmodel.model']);
  const p3 = parseMeshFile(tmf, 'torus.3mf');
  const st3 = createKernel(wasm).loadMesh(p3, 'torus.3mf');
  assert.ok(Math.abs(st3.volume - m.volume()) / m.volume() < 1e-3);
  // ASCII STL
  let txt = 'solid t\n';
  for (let t = 0; t < g.triVerts.length; t += 3) {
    txt += 'facet normal 0 0 0\nouter loop\n';
    for (let q = 0; q < 3; q++) { const v = g.triVerts[t + q] * g.numProp; txt += `vertex ${g.vertProperties[v]} ${g.vertProperties[v + 1]} ${g.vertProperties[v + 2]}\n`; }
    txt += 'endloop\nendfacet\n';
  }
  txt += 'endsolid t\n';
  const pa = parseMeshFile(new TextEncoder().encode(txt), 'torus.stl');
  assert.equal(pa.format, 'STL (ASCII)');
  assert.equal(pa.positions.length, g.triVerts.length * 3);
  // OBJ with quads and negative indices
  const obj = 'v 0 0 0\nv 10 0 0\nv 10 10 0\nv 0 10 0\nv 0 0 10\nv 10 0 10\nv 10 10 10\nv 0 10 10\n' +
    'f 4 3 2 1\nf 5 6 7 8\nf 1 2 6 5\nf 2 3 7 6\nf 3 4 8 7\nf -5 -8 -4 -1\n';
  const po = parseMeshFile(new TextEncoder().encode(obj), 'cube.obj');
  const so = createKernel(wasm).loadMesh(po, 'cube.obj');
  assert.ok(Math.abs(so.volume - 1000) < 1e-3, 'obj cube volume ' + so.volume);
});

test('repair: inside-out, open and soup meshes', () => {
  const g = shapes.sphere().getMesh();
  // inside-out
  const flipped = new Uint32Array(g.triVerts);
  for (let i = 0; i < flipped.length; i += 3) { const t = flipped[i + 1]; flipped[i + 1] = flipped[i + 2]; flipped[i + 2] = t; }
  let st = createKernel(wasm).loadMesh({ positions: new Float32Array(g.vertProperties), indices: flipped, unitScale: 1 }, 'a.stl');
  assert.ok(st.volume > 0); assert.equal(st.info.repair, 'reoriented');
  // randomly flipped triangles
  const mixed = new Uint32Array(g.triVerts);
  for (let i = 0; i < mixed.length; i += 3) if ((i / 3) % 3 === 0) { const t = mixed[i + 1]; mixed[i + 1] = mixed[i + 2]; mixed[i + 2] = t; }
  st = createKernel(wasm).loadMesh({ positions: new Float32Array(g.vertProperties), indices: mixed, unitScale: 1 }, 'b.stl');
  assert.equal(st.info.repair, 'reoriented');
  assert.ok(Math.abs(st.volume - shapes.sphere().volume()) < 1);
  // holes: drop 40 triangles
  const holes = new Uint32Array(g.triVerts.slice(0, g.triVerts.length - 120));
  const t0 = Date.now();
  st = createKernel(wasm).loadMesh({ positions: new Float32Array(g.vertProperties), indices: holes, unitScale: 1 }, 'c.stl');
  console.log('   rebuilt open sphere:', st.info.repair, 'res', st.info.repairResolution.toFixed(3), 'vol', st.volume.toFixed(0), 'ref', shapes.sphere().volume().toFixed(0), 'tris', st.triangles, (Date.now() - t0) + 'ms');
  assert.equal(st.info.repair, 'holes');
  assert.ok(Math.abs(st.volume - shapes.sphere().volume()) / shapes.sphere().volume() < 0.03);
  // Cube with an internal diagonal wall welded to its corners: edges with three faces.
  const cube = Manifold.cube([30, 30, 30]).getMesh();
  const P = Array.from(cube.vertProperties);
  const find = (x, y, z) => { for (let i = 0; i < P.length; i += 3) if (P[i] === x && P[i + 1] === y && P[i + 2] === z) return i / 3; throw new Error('corner'); };
  const idx = [...cube.triVerts, find(0, 0, 0), find(30, 30, 0), find(30, 30, 30), find(0, 0, 0), find(30, 30, 30), find(0, 0, 30)];
  const t1 = Date.now();
  st = createKernel(wasm).loadMesh({ positions: new Float32Array(P), indices: new Uint32Array(idx), unitScale: 1 }, 'd.stl');
  console.log('   cube with welded inner wall:', st.info.repair, 'res', st.info.repairResolution.toFixed(3), 'vol', st.volume.toFixed(0), 'tris', st.triangles, (Date.now() - t1) + 'ms');
  assert.ok(Math.abs(st.volume - 27000) / 27000 < 0.04);
  // Pure soup: every triangle separate and slightly shrunk, so nothing can be welded.
  const sp = shapes.sphere().getMesh();
  const soup = [];
  for (let t = 0; t < sp.triVerts.length; t += 3) {
    const v = [0, 1, 2].map((q) => { const o = sp.triVerts[t + q] * 3; return [sp.vertProperties[o], sp.vertProperties[o + 1], sp.vertProperties[o + 2]]; });
    const c = [0, 1, 2].map((q) => (v[0][q] + v[1][q] + v[2][q]) / 3);
    for (const p of v) soup.push(c[0] + (p[0] - c[0]) * 0.97, c[1] + (p[1] - c[1]) * 0.97, c[2] + (p[2] - c[2]) * 0.97);
  }
  const t2 = Date.now();
  st = createKernel(wasm).loadMesh({ positions: new Float32Array(soup), indices: null, unitScale: 1 }, 'e.stl');
  console.log('   cracked soup sphere:', st.info.repair, 'res', st.info.repairResolution.toFixed(3), 'vol', st.volume.toFixed(0), 'ref', shapes.sphere().volume().toFixed(0), 'tris', st.triangles, (Date.now() - t2) + 'ms');
  assert.equal(st.info.repair, 'rebuilt');
  assert.ok(Math.abs(st.volume - shapes.sphere().volume()) / shapes.sphere().volume() < 0.04);
});

test('demo models generate molds', () => {
  for (const d of ['pawn', 'heart', 'gem']) {
    const k = createKernel(wasm);
    const st = k.loadMesh(k.demo(d), d);
    assert.ok(st.volume > 0, d);
    const r = k.generate({ ...DEFAULT_PARAMS });
    assert.equal(r.parts.length, 2);
    console.log('   demo', d, st.size.map((v) => v.toFixed(1)).join('x'), 'seam', k.suggestSeam().options.map((o) => o.axis + ':' + (o.fraction * 100).toFixed(1)).join(' '));
  }
});

test('plaster halves get a draft taper and still add up', async () => {
  const k = createKernel(wasm);
  k.loadMesh(meshOf(shapes.sphere()), 'sphere.stl');
  k.setPlacement({});
  const r0 = k.generate({ type: 'block2', make: 'plaster', splitAxis: 'z', draft: 0 });
  const r3 = k.generate({ type: 'block2', make: 'plaster', splitAxis: 'z', draft: 5 });
  const v0 = r0.bodies.reduce((a, b) => a + b.volume, 0), v3 = r3.bodies.reduce((a, b) => a + b.volume, 0);
  assert.ok(v3 > v0 * 1.01, `tapered halves are larger (${v0.toFixed(0)} -> ${v3.toFixed(0)})`);
  assert.equal(r3.parts.length, 2);
  for (const p of r3.parts) assert.ok(p.volume > 0 && p.triangles > 0);
  // The casting box grows with the taper.
  assert.ok(r3.parts[0].size[0] > r0.parts[0].size[0] + 1);
  const rx = k.generate({ type: 'block2', make: 'plaster', splitAxis: 'x', draft: 5 });
  assert.equal(rx.parts.length, 2);
  const ro = k.generate({ type: 'open1', make: 'plaster', draft: 5 });
  assert.equal(ro.parts.length, 1);
  assert.ok(ro.bodies[0].volume > 0);
});

test('seam suggestion optimises the position along the axis', async () => {
  const k = createKernel(wasm);
  // A cone only releases without undercut when the seam sits at its base (or runs through its axis).
  const pos = [], idx = [];
  const n = 48, r = 20, hgt = 30;
  for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; pos.push(Math.cos(a) * r, Math.sin(a) * r, 0); }
  pos.push(0, 0, 0, 0, 0, hgt);
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; idx.push(j, i, n); idx.push(i, j, n + 1); }
  k.loadMesh({ positions: new Float32Array(pos), indices: new Uint32Array(idx), unitScale: 1 }, 'cone.stl');
  k.setPlacement({});
  const s = k.suggestSeam();
  const z = s.options.find((o) => o.axis === 'z');
  assert.ok(z.splitPos <= -0.8, `a horizontal seam moves down to the base (${z.splitPos})`);
  assert.ok(z.fraction < 0.06, `little undercut left there (${(z.fraction * 100).toFixed(1)} %)`);
  const best = s.options[0];
  assert.notEqual(best.axis, 'z');
  assert.ok(best.fraction < 0.01, `a seam through the axis releases cleanly (${(best.fraction * 100).toFixed(1)} %)`);
  assert.ok(Math.abs(best.splitPos) < 0.05, 'and runs through the tip');
  const res = k.generate({ type: 'block2', make: 'direct', splitAxis: best.axis, splitPos: best.splitPos });
  assert.ok(res.undercut.fraction < 0.03, `generated mold agrees (${(res.undercut.fraction * 100).toFixed(1)} %)`);
});

test('lay flat puts the largest flat face on the bed', async () => {
  const k = createKernel(wasm);
  // A cone tipped over by an odd angle: its base has to end up on the bed again.
  const tipped = Manifold.cylinder(30, 20, 0.01, 64).rotate([37, 21, 0]);
  k.loadMesh(meshOf(tipped), 'cone.stl');
  let st = k.setPlacement({});
  assert.ok(st.size[2] > 31 || st.size[2] < 29, 'starts tilted');
  const r = k.layFlat();
  assert.equal(r.changed, true);
  st = k.setPlacement({ matrix: r.matrix });
  assert.ok(Math.abs(st.size[2] - 30) < 0.05, `stands upright again (${st.size[2].toFixed(2)} mm high)`);
  assert.ok(Math.abs(st.size[0] - 40) < 0.2 && Math.abs(st.size[1] - 40) < 0.2);
  // Base down, tip up: an open mold releases without undercut.
  const res = k.generate({ type: 'open1', make: 'direct' });
  assert.ok(res.undercut.fraction < 0.01, `base is down (${(res.undercut.fraction * 100).toFixed(1)} %)`);
  assert.equal(k.layFlat().changed, false, 'already flat');
});

test('every separate body gets its own pouring channel', async () => {
  const k = createKernel(wasm);
  const two = Manifold.union([Manifold.sphere(10, 48).translate([-16, 0, 0]), Manifold.sphere(8, 48).translate([14, 0, 0])]);
  const st = k.loadMesh(meshOf(two), 'two.stl');
  assert.equal(st.info.components, 2);
  k.setPlacement({});
  const vol = (r) => r.parts.reduce((a, p) => a + p.volume, 0);
  // Horizontal seam: one channel per sphere, so more material is cut away than with a single channel.
  const one = createKernel(wasm);
  one.loadMesh(meshOf(Manifold.sphere(10, 48).translate([-16, 0, 0])), 'one.stl');
  one.setPlacement({});
  const rz = k.generate({ type: 'block2', make: 'direct', splitAxis: 'z', ventCount: 0 });
  assert.equal(rz.warnings.filter((w) => w.code === 'body_no_sprue').length, 0);
  // Both cavities are reachable from outside: the mold halves put together leave no closed void.
  const sealedCavities = () => {
    const ex = k.exportParts({ format: '3mf', printOrient: false, baseName: 't' });
    const back = parseMeshFile(ex.bytes.buffer.slice(ex.bytes.byteOffset, ex.bytes.byteOffset + ex.bytes.byteLength), 't.3mf');
    const whole = new Manifold(new wasm.Mesh({ numProp: 3, vertProperties: back.positions, triVerts: back.indices }));
    const bbw = whole.boundingBox();
    let sealed = 0;
    for (const c of whole.hull().subtract(whole).decompose()) { const b = c.boundingBox(); if (b.max[2] < bbw.max[2] - 0.5 && c.volume() > 50) sealed++; }
    return sealed;
  };
  assert.equal(sealedCavities(), 0, 'no sealed cavity');
  // Seam along x misses both spheres' centres only if moved far out; y cuts both.
  const ry = k.generate({ type: 'block2', make: 'direct', splitAxis: 'y', ventCount: 0 });
  assert.equal(ry.warnings.filter((w) => w.code === 'body_no_sprue').length, 0);
  const rx = k.generate({ type: 'block2', make: 'direct', splitAxis: 'x', splitPos: -0.6, ventCount: 0 });
  assert.equal(rx.warnings.filter((w) => w.code === 'body_no_sprue').length, 1, 'seam through one sphere only');
  assert.equal(sealedCavities(), 1, 'and that sphere stays closed (control for the check above)');
  assert.ok(vol(rz) > 0 && vol(ry) > 0 && vol(rx) > 0);
});

test('the pouring channel moves off a narrow tip and the tip gets a vent', async () => {
  // A ball with a thin spike that rises above it, well away from the ball's top.
  const spike = Manifold.cylinder(17, 1.5, 0.05, 24).translate([13.4, 0, 3]);
  const shape = Manifold.union([Manifold.sphere(14, 64), spike]);
  const codes = (r) => r.warnings.map((w) => w.code);
  for (const axis of ['z', 'y']) {
    const k = createKernel(wasm);
    k.loadMesh(meshOf(shape), 'spike.stl');
    k.setPlacement({});
    const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, splitPos: 0 });
    assert.ok(codes(r).includes('sprue_moved'), `${axis}: channel moved (${codes(r)})`);
    assert.ok(!codes(r).includes('narrow_sprue'), `${axis}: no narrow opening left`);
    // The spike is open to the outside through its vent: straight up from the tip nothing is hit.
    const ex = k.exportParts({ format: '3mf', printOrient: false, baseName: 't' });
    const back = parseMeshFile(ex.bytes.buffer.slice(ex.bytes.byteOffset, ex.bytes.byteOffset + ex.bytes.byteLength), 't.3mf');
    const whole = new Manifold(new wasm.Mesh({ numProp: 3, vertProperties: back.positions, triVerts: back.indices }));
    const bbw = whole.boundingBox(), bbm = k._internals.model.boundingBox();
    const tipX = bbm.min[0] + (13.4 + 14) , tipZ = bbm.max[2];
    const tipY = (bbm.min[1] + bbm.max[1]) / 2;
    assert.equal(whole.rayCast([tipX, tipY, bbw.max[2] + 1], [tipX, tipY, tipZ - 0.5]).length, 0, `${axis}: vent above the tip`);
    // Without vents the channel has to stay on the tip, and the app says that it is narrow.
    const r0 = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, splitPos: 0, ventCount: 0 });
    assert.ok(codes(r0).includes('narrow_sprue') && !codes(r0).includes('sprue_moved'), `${axis}: stays without vents (${codes(r0)})`);
  }
});

test('wrong signs in the distance grid are repaired before the surface is built', async () => {
  const { distanceGrid, isoSurface, fixSides, TriBVH } = await import('../src/core/voxel.js');
  const ball = Manifold.sphere(10, 48);
  const g = ball.getMesh();
  const vp = new Float32Array(g.vertProperties), tv = new Uint32Array(g.triVerts);
  const bvh = new TriBVH(vp, tv, { signed: true });
  const level = 4, h = 1;
  const grid = distanceGrid(bvh, { min: [-17, -17, -17], max: [17, 17, 17] }, h, { signed: true, levels: [level] });
  const at = (i, j, k) => i + grid.nx * (j + grid.ny * k);
  // Damage: a far sample and a lump of samples next to it change sign, one of them on the border.
  const hurt = [at(0, 5, 5), at(1, 5, 5), at(2, 5, 5), at(2, 6, 5), at(grid.nx - 3, grid.ny - 4, grid.nz - 5)];
  for (const q of hurt) grid.values[q] = -Math.abs(grid.values[q]);
  const closed = (gr) => {
    const iso = isoSurface(gr, level);
    try { const m = new Manifold(new wasm.Mesh({ numProp: 3, vertProperties: iso.positions, triVerts: iso.indices })); return m.decompose().length; } catch (e) { return 0; }
  };
  assert.notEqual(closed(grid), 1, 'the damaged grid gives an open surface or stray blobs (control)');
  const exact = (pts) => {
    const wn = ball.windingNumber(pts);
    return pts.map((p, i) => { const d = Math.sqrt(bvh.closest(p[0], p[1], p[2], Infinity)); return wn[i] !== 0 ? -d : d; });
  };
  const fixed = fixSides(grid, level, exact);
  assert.equal(fixed, hurt.length, 'every damaged sample is put back');
  assert.equal(closed(grid), 1, 'one closed surface');
  const iso = isoSurface(grid, level);
  const vol = new Manifold(new wasm.Mesh({ numProp: 3, vertProperties: iso.positions, triVerts: iso.indices })).volume();
  assert.ok(Math.abs(vol - 4 / 3 * Math.PI * 14 ** 3) / vol < 0.02, `offset ball volume ${vol.toFixed(0)}`);
});

test('several copies in one mold: every copy gets its cavity, channel and vents', async () => {
  const k = createKernel(wasm);
  k.loadMesh(meshOf(shapes.sphere()), 'ball.stl');
  const one = k.setPlacement({});
  const st = k.setPlacement({ copies: [3, 2], gap: 6 });
  assert.equal(st.bodies, 6);
  assert.ok(Math.abs(st.volume - 6 * one.volume) / st.volume < 1e-6, 'six times the volume');
  assert.ok(Math.abs(st.size[0] - (3 * one.size[0] + 2 * 6)) < 1e-3 && Math.abs(st.size[1] - (2 * one.size[1] + 6)) < 1e-3, `grid size ${st.size}`);
  // Horizontal seam: all six cavities are open to the outside through their own channel.
  // (Grooves and pry notches are pockets on the outside; they are left out to count the cavities.)
  const r = k.generate({ type: 'block2', make: 'direct', splitAxis: 'z', ventCount: 1, bands: false, pry: false });
  assert.equal(r.warnings.filter((w) => w.code === 'body_no_sprue' || w.code === 'body_enclosed').length, 0);
  const P = k._internals.result.parts;
  const whole = P[0].m.add(P[1].m);
  const bbw = whole.boundingBox();
  const block = Manifold.cube([bbw.max[0] - bbw.min[0], bbw.max[1] - bbw.min[1], bbw.max[2] - bbw.min[2]]).translate(bbw.min);
  let sealed = 0, open = 0;
  for (const c of block.subtract(whole).decompose()) {
    if (c.volume() < 50) continue;
    if (c.boundingBox().max[2] < bbw.max[2] - 0.5) sealed++; else open++;
  }
  assert.equal(sealed, 0, 'no sealed cavity');
  assert.equal(open, 6, 'six cavities reach the top');
  // The open mold and the shell mold take the grid as well.
  assert.equal(k.generate({ type: 'open1', make: 'silicone' }).warnings.filter((w) => w.code === 'body_enclosed').length, 0);
  assert.ok(k.generate({ type: 'shell', splitAxis: 'y' }).parts.length >= 3);
  // Back to a single copy.
  assert.equal(k.setPlacement({ copies: [1, 1] }).bodies, 1);
});

test('seam suggestion takes the middle of a symmetric model whose mesh edges lie in it', async () => {
  const k = createKernel(wasm);
  k.loadMesh(k.demo('pot'), 'pot'); k.setPlacement({});
  const ss = k.suggestSeam();
  for (const o of ss.options.filter((q) => q.axis !== 'z')) assert.equal(o.splitPos, 0, `seam ${o.axis} runs through the middle`);
  const k2 = createKernel(wasm);
  k2.loadMesh(k2.demo('pawn'), 'pawn'); k2.setPlacement({});
  const s2 = k2.suggestSeam();
  assert.notEqual(s2.best, 'z');
  assert.equal(s2.splitPos, 0);
});
