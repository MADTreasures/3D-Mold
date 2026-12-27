// Printed molds of three, four, six and eight parts: the parts come apart and let the casting go.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { createKernel } from '../src/core/kernel.js';

const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;

function meshOf(m) { const g = m.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts), format: 'test', unitScale: 1 }; }
const boxOf = (m) => { const b = m.boundingBox(); return Manifold.cube([b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]]).translate(b.min); };
const models = {
  sphere: () => meshOf(Manifold.sphere(18, 64)),
  bottle: () => meshOf(Manifold.union([Manifold.cylinder(30, 12, 12, 48), Manifold.cylinder(14, 5, 5, 48).translate([0, 0, 29]), Manifold.sphere(7, 32).translate([0, 0, 46])])),
  // A four-pointed star: every quarter of it widens towards its own corner.
  star: () => meshOf(Manifold.extrude(new wasm.CrossSection([[[20, 0], [5, 5], [0, 20], [-5, 5], [-20, 0], [-5, -5], [0, -20], [5, -5]]]), 30)),
};
const demos = ['pawn', 'heart'];
function load(name) {
  const k = createKernel(wasm);
  if (demos.includes(name)) k.loadMesh(k.demo(name), name);
  else k.loadMesh(models[name](), name + '.stl');
  k.setPlacement({});
  return k;
}
const STEPS = [0.3, 1, 3, 8, 20, 60];
function collides(moving, dir, staying) {
  let worst = 0;
  for (const d of STEPS) worst = Math.max(worst, moving.translate([dir[0] * d, dir[1] * d, dir[2] * d]).intersect(staying).volume());
  return worst;
}

for (const name of [...Object.keys(models), ...demos]) {
  for (const n of [3, 4, 5, 6, 7, 8, 9]) {
    test(`${n}-part mold comes apart: ${name}`, () => {
      for (const axis of ['x', 'y']) {
        const k = load(name);
        const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, parts: n });
        const P = k._internals.result.parts;
        assert.equal(P.length, n, `${n} parts`);
        assert.ok(r.seam2, 'the second seam is reported');
        if (n > 4) {
          assert.equal(r.seam2.fan.rays.length, n - 2, 'all seams are reported');
          // Every part is printed standing on one of its flat outer faces.
          const mb = Manifold.union(P.map((q) => q.m)).boundingBox();
          for (const p of P) {
            const a = p.up.findIndex((v) => Math.abs(v) > 0.5), pb = p.m.boundingBox();
            assert.ok(a === 0 || a === 1, 'lies on a side face');
            const onFace = p.up[a] > 0 ? Math.abs(pb.min[a] - mb.min[a]) : Math.abs(pb.max[a] - mb.max[a]);
            assert.ok(onFace < 1e-6, `${name} ${axis}: part ${p.id} reaches the face it is printed on`);
          }
        }
        const model = k._internals.model, mv = model.volume();
        for (const p of P) assert.equal(p.m.decompose().length, 1, `${name} ${axis}: part ${p.id} is one piece`);
        for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
          const ov = P[i].m.intersect(P[j].m).volume();
          assert.ok(ov < 0.05, `parts ${P[i].id} and ${P[j].id} do not overlap (${ov.toFixed(3)})`);
        }
        const mold = Manifold.union(P.map((p) => p.m));
        assert.ok(mold.intersect(model).volume() < Math.max(0.05, mv * 1e-4), 'the model is left free');
        let cast = null;
        for (const c of boxOf(mold).subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
        assert.ok(cast, 'one cavity holds the model');
        assert.ok(cast.boundingBox().max[2] >= mold.boundingBox().max[2] - 1e-6, 'the cavity is open at the top');
        // Every part leaves along its own direction without running into the others (keys included).
        for (const p of P) {
          const others = Manifold.union(P.filter((o) => o !== p).map((o) => o.m));
          const hit = collides(p.m, p.pull, others);
          assert.ok(hit < 0.05, `${name} ${axis}: part ${p.id} leaves the others (${hit.toFixed(3)} mm3)`);
        }
        // Where the app reports no undercut, the casting (channel and vents included) lets every part go.
        if (r.undercut.fraction < 1e-3) {
          const tol = Math.max(1, cast.volume() * 2.5e-3);
          for (const p of P) {
            const hit = collides(p.m, p.pull, cast);
            assert.ok(hit < tol, `${name} ${axis}: part ${p.id} leaves the casting (${hit.toFixed(2)} mm3, tolerance ${tol.toFixed(2)})`);
          }
        }
        console.log(`  ${name} ${axis} ${n} parts: undercut ${(r.undercut.fraction * 100).toFixed(1)} %, warnings ${r.warnings.map((w) => w.code).join(',') || '-'}`);
      }
    });
  }
}

test('print layout: many parts are set in rows that fit the bed', () => {
  const k = load('pawn');
  for (const bedX of [220, 120]) {
    k.generate({ type: 'block2', make: 'direct', splitAxis: 'x', parts: 8, bed: [bedX, 220, 250] });
    const P = k._internals.result.parts;
    const placed = P.map((p) => p.m.transform(p.layout));
    const all = Manifold.union(placed).boundingBox();
    assert.ok(all.max[0] - all.min[0] <= bedX, `the rows fit a bed of ${bedX} mm (${(all.max[0] - all.min[0]).toFixed(1)})`);
    assert.ok(Math.abs(all.min[0] + all.max[0]) < 1 && Math.abs(all.min[1] + all.max[1]) < 1, 'centred on the bed');
    for (const m of placed) assert.ok(Math.abs(m.boundingBox().min[2]) < 1e-6, 'every part stands on the bed');
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i].boundingBox(), b = placed[j].boundingBox();
      const apart = a.max[0] < b.min[0] - 1 || b.max[0] < a.min[0] - 1 || a.max[1] < b.min[1] - 1 || b.max[1] < a.min[1] - 1;
      assert.ok(apart, `parts ${P[i].id} and ${P[j].id} keep their distance`);
    }
  }
  // Two halves still lie next to each other in one row.
  k.generate({ type: 'block2', make: 'direct', splitAxis: 'x' });
  const H = k._internals.result.parts.map((p) => p.m.transform(p.layout).boundingBox());
  assert.ok(Math.abs((H[0].min[1] + H[0].max[1]) - (H[1].min[1] + H[1].max[1])) < 1e-6);
});

test('more parts only where they are possible', () => {
  const k = load('bottle');
  assert.equal(k.generate({ type: 'block2', make: 'silicone', splitAxis: 'x', parts: 4 }).parts.length, 2, 'casting boxes stay two');
  const r = k.generate({ type: 'block2', make: 'direct', splitAxis: 'z', parts: 3 });
  assert.equal(r.parts.length, 3);
  assert.notEqual(r.seam.axis, 'z', 'the first seam stands upright');
});

// ---------------------------------------------------------------- candle wick
test('wick channel: the cavity opens on the side opposite the pouring channel', () => {
  const airOf = (mold, model) => {
    const mv = model.volume();
    for (const c of boxOf(mold).subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) return c;
    return null;
  };
  for (const name of ['bottle', 'pawn', 'heart']) {
    for (const axis of ['x', 'z']) {
      for (const make of ['direct', 'silicone']) {
        const k = load(name);
        const model = k._internals.model;
        const run = (wick) => {
          k.generate({ type: 'block2', make, splitAxis: axis, wick, wickD: 2, ventCount: 0, bands: false });
          const R = k._internals.result;
          const H = make === 'direct' ? R.parts : R.bodies;
          const mold = H[0].m.add(H[1].m);
          return { air: airOf(mold, model), mold, H };
        };
        const off = run(false), on = run(true);
        const zb = on.mold.boundingBox().min[2];
        assert.ok(off.air.boundingBox().min[2] > zb + 1, `${name} ${make} ${axis}: closed below without a wick`);
        assert.ok(on.air.boundingBox().min[2] <= zb + 1e-6, `${name} ${make} ${axis}: the wick channel reaches the underside`);
        const extra = on.air.volume() - off.air.volume();
        assert.ok(extra > 0 && extra < 400, `only a fine channel is added (${extra.toFixed(1)} mm3)`);
        for (const h of on.H) assert.equal(h.m.decompose().length, 1);
      }
    }
  }
  // Open mold: the hole leaves through the closed end, one per copy.
  const k = load('bottle');
  k.setPlacement({ copies: [2, 1], gap: 6 });
  k.generate({ type: 'open1', make: 'direct', wick: true });
  const A = k._internals.result.parts[0].m;
  const air = boxOf(A).subtract(A).decompose().filter((c) => c.volume() > 100);
  assert.equal(air.length, 2);
  for (const c of air) assert.ok(c.boundingBox().max[2] >= A.boundingBox().max[2] - 1e-6 && c.boundingBox().min[2] <= 1e-6, 'open at both ends');
});
