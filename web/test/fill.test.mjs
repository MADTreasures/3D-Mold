// Rigid molds with "fill undercuts": the casting has to leave both halves on a straight pull.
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
  torus: () => meshOf(Manifold.revolve([[[12, -5], [22, -5], [22, 5], [12, 5]]], 64)),
  bottle: () => meshOf(Manifold.union([Manifold.cylinder(30, 12, 12, 48), Manifold.cylinder(14, 5, 5, 48).translate([0, 0, 29]), Manifold.sphere(7, 32).translate([0, 0, 46])])),
  bracket: () => meshOf(Manifold.union([Manifold.cube([40, 12, 6]), Manifold.cube([6, 12, 30]), Manifold.cube([18, 12, 6]).translate([0, 0, 24])])),
  mushroom: () => meshOf(Manifold.union([Manifold.cylinder(20, 5, 5, 48), Manifold.sphere(14, 48).translate([0, 0, 26])])),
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
  test(`filled two-part mold lets the casting go: ${name}`, () => {
    for (const axis of ['x', 'y', 'z']) {
      const k = load(name);
      const plain = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, ventCount: 0 });
      const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, fill: true, cavityDraft: 2, ventCount: 0 });
      const filled = r.warnings.find((w) => w.code === 'undercut_filled');
      assert.ok(filled, 'the fill is reported');
      assert.equal(r.undercut.fraction, 0);
      const P = k._internals.result.parts;
      const model = k._internals.model, mv = model.volume();
      const mold = P[0].m.add(P[1].m);
      assert.ok(mold.intersect(model).volume() < Math.max(0.05, mv * 1e-4), `${axis}: the model is not cut into`);
      let cast = null;
      for (const c of boxOf(mold).subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
      assert.ok(cast, 'one cavity holds the model');
      // The casting may not hang in either half: pulled out of each along that half's direction.
      const tol = Math.max(1, cast.volume() * 2.5e-3);
      for (const p of P) {
        const dir = p.pull.map((v) => -v);
        const hit = collides(cast, dir, p.m);
        assert.ok(hit < tol, `${name} ${axis}: casting leaves half ${p.id} (${hit.toFixed(2)} mm3 collide, tolerance ${tol.toFixed(2)})`);
      }
      // Where nothing was in the way, nothing is added.
      if (plain.undercut.fraction < 1e-3) assert.ok(filled.pct < 12, `${name} ${axis}: only draft is added (${filled.pct} %)`);
    }
  });
}

test('filled open mold lets the casting go upwards', () => {
  for (const name of ['mushroom', 'bottle', 'pawn']) {
    const k = load(name);
    const r = k.generate({ type: 'open1', make: 'direct', fill: true, cavityDraft: 3 });
    assert.ok(r.warnings.some((w) => w.code === 'undercut_filled'));
    const A = k._internals.result.parts[0];
    const model = k._internals.model, mv = model.volume();
    assert.equal(A.m.decompose().length, 1);
    assert.ok(A.m.intersect(model).volume() < Math.max(0.05, mv * 2e-3), 'the model is not cut into');
    let cast = null;
    for (const c of boxOf(A.m).subtract(A.m).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
    assert.ok(cast);
    const hit = collides(cast, [0, 0, -1], A.m);
    assert.ok(hit < Math.max(1, cast.volume() * 2.5e-3), `${name}: casting leaves the open mold (${hit.toFixed(2)} mm3)`);
  }
});

// ---------------------------------------------------------------- closure
test('rubber-band grooves run around rigid molds and never cut into the cavity', () => {
  for (const name of ['bottle', 'bracket', 'pawn']) {
    for (const axis of ['x', 'z']) {
      for (const make of ['direct', 'plaster']) {
        const k = load(name);
        assert.equal(k.generate({ type: 'block2', make, splitAxis: axis, bands: false }).band, null);
        const on = k.generate({ type: 'block2', make, splitAxis: axis, bands: true });
        assert.ok(on.band && on.band.n >= 1 && on.band.loop > 20, `${name} ${make} ${axis}: grooves are reported`);
        const halves = make === 'direct' ? k._internals.result.parts : k._internals.result.bodies;
        const mold = halves[0].m.add(halves[1].m);
        // Grooves take a little material from the outside only: the model's cavity is untouched.
        const model = k._internals.model, mv = model.volume();
        let cast = null;
        for (const c of boxOf(mold).subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
        assert.ok(cast, 'the cavity is still closed off from the grooves');
        for (const h of halves) assert.equal(h.m.decompose().length, 1, 'each half stays one piece');
      }
    }
  }
  // Silicone halves get no grooves.
  const k = load('bottle');
  assert.equal(k.generate({ type: 'block2', make: 'silicone', splitAxis: 'x' }).band, null);
});

test('shell jacket: grooves and printed clamps', () => {
  for (const name of ['bottle', 'pawn', 'heart']) {
    const k = load(name);
    const r = k.generate({ type: 'shell', splitAxis: 'x', clamps: true, masterFused: false });
    assert.ok(r.band && r.band.n >= 1, `${name}: grooves on the jacket`);
    const P = k._internals.result.parts, Bd = k._internals.result.bodies;
    const clamps = P.filter((p) => p.role === 'clamp');
    assert.ok(clamps.length >= 1, `${name}: at least one clamp`);
    const jackets = P.filter((p) => p.role === 'jacket');
    for (const j of jackets) assert.equal(j.m.decompose().length, 1);
    const closed = jackets[0].m.add(jackets[1].m);
    for (const c of clamps) {
      assert.equal(c.m.decompose().length, 1);
      // A clamp touches the jacket without cutting into it, and goes on from above.
      for (const o of [...P.filter((p) => p !== c), ...Bd]) assert.ok(c.m.intersect(o.m).volume() < 0.05, `${name}: clamp ${c.id} is clear of ${o.role}${o.id}`);
      assert.ok(collides(c.m, [0, 0, 1], closed) < 0.05, 'the clamp lifts off upwards');
      // It grips both halves: pulled sideways with a half, it would run into the other one.
      const bb = c.m.boundingBox(), jb = closed.boundingBox();
      assert.ok(bb.min[0] < jb.min[0] - 1 && bb.max[0] > jb.max[0] + 1, 'the clamp reaches over both halves');
    }
  }
});

// ---------------------------------------------------------------- pry notches
test('pry notches: slots on the seams that reach the outside and leave keys, bolts and cavity alone', () => {
  for (const [name, P] of [['bottle', { splitAxis: 'x' }], ['bottle', { splitAxis: 'z' }], ['bottle', { splitAxis: 'x', bolts: true }], ['pawn', { splitAxis: 'x', parts: 4 }], ['pawn', { splitAxis: 'y', parts: 8 }], ['pawn', { splitAxis: 'x', parts: 5 }], ['pawn', { splitAxis: 'y', parts: 9 }]]) {
    const k = load(name);
    const run = (pry) => {
      const r = k.generate({ type: 'block2', make: 'direct', ventCount: 0, ...P, pry });
      return { r, parts: k._internals.result.parts.map((p) => ({ id: p.id, pull: p.pull, m: p.m.translate([0, 0, 0]) })) };
    };
    const off = run(false), on = run(true);
    assert.equal(off.r.notches, 0);
    assert.ok(on.r.notches >= 2, `${name}: at least one notch on each side of the first seam`);
    const mOff = Manifold.union(off.parts.map((p) => p.m)), mOn = Manifold.union(on.parts.map((p) => p.m));
    assert.ok(mOn.subtract(mOff).volume() < 1e-6, 'notches only take material away');
    const cuts = mOff.subtract(mOn).decompose().filter((c) => c.volume() > 0.01);
    assert.equal(cuts.length, on.r.notches, 'every notch is a pocket of its own');
    const bb = mOn.boundingBox();
    const model = k._internals.model;
    for (const c of cuts) {
      const b = c.boundingBox();
      assert.ok(c.volume() < 150, `a small slot (${c.volume().toFixed(0)} mm3)`);
      assert.ok([0, 1].some((a) => Math.abs(b.min[a] - bb.min[a]) < 1e-3 || Math.abs(b.max[a] - bb.max[a]) < 1e-3), 'open to the outside');
      // Far from the cavity: the wall behind the slot stays.
      assert.ok(c.intersect(model).isEmpty(), 'not into the cavity');
    }
    // Same parts otherwise: one piece each, and they still leave along their pull.
    for (const p of on.parts) {
      assert.equal(p.m.decompose().length, 1, `part ${p.id} is one piece`);
      const others = Manifold.union(on.parts.filter((o) => o !== p).map((o) => o.m));
      let worst = 0;
      for (const d of [0.3, 1, 3, 8, 20, 60]) worst = Math.max(worst, p.m.translate(p.pull.map((v) => v * d)).intersect(others).volume());
      assert.ok(worst < 0.05, `${name}: part ${p.id} leaves the others (${worst.toFixed(3)})`);
    }
    // The cavity is as tight as before: the air inside did not gain a way out.
    const air = (mold) => boxOf(mold).subtract(mold).decompose().filter((c) => c.intersect(model).volume() > model.volume() * 0.5)[0];
    assert.ok(Math.abs(air(mOn).volume() - air(mOff).volume()) < 1e-3, 'the cavity is unchanged');
  }
  // Casting boxes get none.
  const k = load('bottle');
  assert.equal(k.generate({ type: 'block2', make: 'silicone', splitAxis: 'x' }).notches, 0);
});
