// Printed cores for hollow vessels: the inside of a pot becomes a part of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { createKernel } from '../src/core/kernel.js';

const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;

function meshOf(m) { const g = m.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts), format: 'test', unitScale: 1 }; }
const boxOf = (m) => { const b = m.boundingBox(); return Manifold.cube([b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]]).translate(b.min); };
const pot = () => Manifold.revolve([[[0, 0], [20, 0], [28, 40], [25, 40], [18, 4], [0, 4]]], 72);
const models = {
  // A planter that widens towards its opening.
  pot: () => meshOf(pot()),
  // The same one standing on its rim: the core then comes from below.
  potDown: () => meshOf(pot().rotate([180, 0, 0])),
  // A square box with a drafted pocket.
  tray: () => meshOf(Manifold.cube([50, 36, 24], true).subtract(Manifold.hull([Manifold.cube([44, 30, 0.1], true).translate([0, 0, 12]), Manifold.cube([38, 24, 0.1], true).translate([0, 0, -8])]))),
  // A vase with a belly: no rigid core comes out of it.
  belly: () => meshOf(Manifold.revolve([[[0, 0], [15, 0], [22, 20], [14, 45], [16, 50], [13, 50], [11, 45], [19, 20], [12, 3], [0, 3]]], 72)),
};
function load(name) {
  const k = createKernel(wasm);
  k.loadMesh(models[name](), name + '.stl');
  k.setPlacement({});
  return k;
}
const STEPS = [0.3, 1, 3, 8, 20, 60];
function collides(moving, dir, staying) {
  let worst = 0;
  for (const d of STEPS) worst = Math.max(worst, moving.translate([dir[0] * d, dir[1] * d, dir[2] * d]).intersect(staying).volume());
  return worst;
}

for (const name of ['pot', 'potDown', 'tray']) {
  test(`mold with a printed core: ${name}`, () => {
    for (const axis of ['x', 'y']) {
      const k = load(name);
      const plain = k.generate({ type: 'block2', make: 'direct', splitAxis: axis });
      assert.ok(plain.undercut.fraction > 0.1, 'without a core the inside is an undercut');
      const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, core: true });
      const P = k._internals.result.parts;
      assert.deepEqual(P.map((p) => p.role), ['half', 'half', 'core']);
      assert.ok(r.undercut.fraction < 0.01, `${name} ${axis}: with the core nothing is trapped (${(r.undercut.fraction * 100).toFixed(1)} %)`);
      const [A, B, C] = P;
      const model = k._internals.model, mv = model.volume();
      for (const p of P) assert.equal(p.m.decompose().length, 1, `${p.role}${p.id} is one piece`);
      for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(P[i].m.intersect(P[j].m).volume() < 0.05, `${P[i].id} and ${P[j].id} do not overlap`);
      const mold = Manifold.union(P.map((p) => p.m));
      assert.ok(mold.intersect(model).volume() < Math.max(0.05, mv * 1e-4), 'the model is left free');
      let cast = null;
      // What the closed mold leaves free inside the block of the two halves.
      const block = boxOf(A.m.add(B.m));
      for (const c of block.subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
      assert.ok(cast, 'one cavity holds the model');
      // The cavity is the model plus channels: the core fills the inside of the vessel.
      assert.ok(cast.volume() < mv * 1.12 + 900, `the inside is not cast (${cast.volume().toFixed(0)} vs model ${mv.toFixed(0)} mm3)`);
      assert.ok(cast.boundingBox().max[2] >= block.boundingBox().max[2] - 1e-6, 'the cavity is open at the top');
      const tol = Math.max(1, cast.volume() * 2.5e-3);
      // The halves leave sideways: clear of the casting and of the core that stays in it.
      for (const h of [A, B]) {
        const hit = collides(h.m, h.pull, cast.add(C.m));
        assert.ok(hit < tol, `${name} ${axis}: half ${h.id} leaves casting and core (${hit.toFixed(2)} mm3)`);
        assert.ok(collides(h.m, h.pull, h === A ? B.m : A.m) < 0.05, 'the halves leave each other');
      }
      // Then the core leaves the casting along its own direction; it also goes in and out of the closed mold.
      const hitC = collides(C.m, C.pull, cast);
      assert.ok(hitC < tol, `${name} ${axis}: the core leaves the casting (${hitC.toFixed(2)} mm3)`);
      assert.ok(collides(C.m, C.pull, A.m.add(B.m)) < 0.05, 'the core slides out of the closed mold');
      assert.equal(Math.abs(C.pull[2]), 1, 'the core moves vertically');
      assert.equal(C.pull[2], name === 'potDown' ? -1 : 1);
      // The stem holds the core in place: it reaches through the mold wall.
      const cb = C.m.boundingBox(), mb = A.m.add(B.m).boundingBox();
      if (C.pull[2] > 0) assert.ok(cb.max[2] > mb.max[2] + 2, 'the stem ends in a flange on top of the mold');
      else assert.ok(Math.abs(cb.min[2] - mb.min[2]) < 1e-6, 'the stem ends flush with the underside');
    }
  });
}

test('no core where none comes out', () => {
  const k = load('belly');
  const r = k.generate({ type: 'block2', make: 'direct', splitAxis: 'x', core: true });
  assert.ok(r.warnings.some((w) => w.code === 'no_core'));
  assert.deepEqual(r.parts.map((p) => p.role), ['half', 'half']);
  assert.ok(r.undercut.fraction > 0.1, 'the undercut is still reported');
  // A horizontal seam or casting boxes ignore the option.
  const k2 = load('pot');
  assert.deepEqual(k2.generate({ type: 'block2', make: 'direct', splitAxis: 'z', core: true }).parts.map((p) => p.role), ['half', 'half']);
  assert.deepEqual(k2.generate({ type: 'block2', make: 'silicone', splitAxis: 'x', core: true }).parts.map((p) => p.role), ['box', 'box']);
});

test('the example models work with what they are meant for', () => {
  const k = createKernel(wasm);
  k.loadMesh(k.demo('pot'), 'pot'); k.setPlacement({});
  for (const axis of ['x', 'y']) {
    const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis, core: true });
    assert.deepEqual(r.parts.map((p) => p.role), ['half', 'half', 'core']);
    assert.ok(r.undercut.fraction < 0.01, `planter ${axis}: ${(r.undercut.fraction * 100).toFixed(1)} % undercut`);
    assert.equal(r.warnings.filter((w) => w.code !== 'narrow_sprue').length, 0, JSON.stringify(r.warnings));
  }
  // Standing on its rim it is poured over the broad base, the core comes from below.
  k.setPlacement({ matrix: [1, 0, 0, 0, -1, 0, 0, 0, -1] });
  const down = k.generate({ type: 'block2', make: 'direct', splitAxis: 'x', core: true });
  assert.deepEqual(down.parts.map((p) => p.role), ['half', 'half', 'core']);
  assert.equal(down.parts[2].pull[2], -1);
  assert.equal(down.warnings.length, 0, JSON.stringify(down.warnings));

  const c = createKernel(wasm);
  c.loadMesh(c.demo('candle'), 'candle'); c.setPlacement({});
  for (const type of ['block2', 'open1']) {
    const r = c.generate({ type, make: 'silicone', splitAxis: 'x', wick: true });
    assert.ok(r.parts.length >= 1 && r.bodies.length >= 1);
    for (const p of [...c._internals.result.parts, ...c._internals.result.bodies]) assert.equal(p.m.decompose().length, 1, `${type}: ${p.role}${p.id} is one piece`);
  }
  assert.equal(c.generate({ type: 'shell', splitAxis: 'x' }).bodies.length, 1);
});
