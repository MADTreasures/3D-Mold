// Physical checks on the generated molds: parts must not overlap, the cavity has to be the
// model (plus channels) and reach the outside, casting boxes have to hold their mold half.
import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { createKernel } from '../src/core/kernel.js';

const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;

function meshOf(m) { const g = m.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts), format: 'test', unitScale: 1 }; }
const bbVol = (m) => { const b = m.boundingBox(); return (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]); };
const boxOf = (m, pad = 0) => { const b = m.boundingBox(); return Manifold.cube([b.max[0] - b.min[0] + 2 * pad, b.max[1] - b.min[1] + 2 * pad, b.max[2] - b.min[2] + 2 * pad]).translate([b.min[0] - pad, b.min[1] - pad, b.min[2] - pad]); };

const models = {
  sphere: () => meshOf(Manifold.sphere(18, 64)),
  torus: () => meshOf(Manifold.revolve([[[12, -5], [22, -5], [22, 5], [12, 5]]], 64)),
  bottle: () => meshOf(Manifold.union([Manifold.cylinder(30, 12, 12, 48), Manifold.cylinder(14, 5, 5, 48).translate([0, 0, 29]), Manifold.sphere(7, 32).translate([0, 0, 46])])),
  bracket: () => meshOf(Manifold.union([Manifold.cube([40, 12, 6]), Manifold.cube([6, 12, 30]), Manifold.cube([18, 12, 6]).translate([0, 0, 24])])),
};
const demos = ['pawn', 'heart', 'gem'];

function load(name) {
  const k = createKernel(wasm);
  if (demos.includes(name)) k.loadMesh(k.demo(name), name);
  else k.loadMesh(models[name](), name + '.stl');
  k.setPlacement({});
  return k;
}
const parts = (k) => k._internals.result.parts;
const bodies = (k) => k._internals.result.bodies;
const overlap = (a, b) => a.m.intersect(b.m).volume();
const single = (p, label) => assert.equal(p.m.decompose().length, 1, `${label}: ${p.role}${p.id} is one piece`);

for (const name of [...Object.keys(models), ...demos]) {
  for (const axis of ['x', 'y', 'z']) {
    test(`two-part printed mold is sound: ${name}, seam ${axis}`, () => {
      const k = load(name);
      const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis });
      const [A, B] = parts(k);
      const model = k._internals.model;
      const mv = model.volume();
      assert.ok(overlap(A, B) < Math.max(0.05, mv * 1e-5), `halves do not overlap (${overlap(A, B).toFixed(4)} mm3)`);
      const floating = r.warnings.some((w) => w.code === 'floating_cores');
      if (!floating) { single(A, name); single(B, name); }
      const mold = A.m.add(B.m);
      // The halves leave the model free ...
      const intrude = mold.intersect(model).volume();
      assert.ok(intrude < Math.max(0.05, mv * 1e-4), `nothing reaches into the casting (${intrude.toFixed(4)} mm3)`);
      // ... and the model sits in a cavity that is open to the outside.
      const outer = boxOf(mold, 1);
      const air = outer.subtract(mold).decompose();
      const ob = outer.boundingBox();
      let host = null;
      for (const c of air) if (c.intersect(model).volume() > mv * 0.5) host = c;
      assert.ok(host, 'the model lies in one cavity');
      const hb = host.boundingBox();
      const reaches = [0, 1, 2].some((i) => hb.min[i] <= ob.min[i] + 1e-6 || hb.max[i] >= ob.max[i] - 1e-6);
      assert.ok(reaches, 'the cavity is connected to the outside (pouring channel)');
      assert.ok(host.intersect(model).volume() > mv * 0.9999, 'the whole model is inside that cavity');
    });
  }

  test(`casting boxes hold their mold half: ${name}`, () => {
    for (const make of ['silicone', 'plaster']) {
      for (const axis of ['x', 'z']) {
        const k = load(name);
        k.generate({ type: 'block2', make, splitAxis: axis });
        const P = parts(k), Bd = bodies(k);
        assert.equal(P.length, 2); assert.equal(Bd.length, 2);
        for (let i = 0; i < 2; i++) {
          const box = P[i], body = Bd[i];
          single(box, `${name} ${make} ${axis}`);
          const ov = overlap(box, body);
          assert.ok(ov < 0.05, `box and cast half do not overlap (${ov.toFixed(4)})`);
          // The cast half fills the box completely: together they are a solid block.
          const gap = bbVol(box.m) - box.m.volume() - body.m.volume();
          assert.ok(Math.abs(gap) < bbVol(box.m) * 1e-4 + 0.5, `box + cast half form a solid block (${make}, ${axis}, gap ${gap.toFixed(3)} mm3)`);
          // The box is open on exactly one side: the cast half reaches one face of the box.
          const bb = box.m.boundingBox(), cb = body.m.boundingBox();
          let open = 0;
          for (let a = 0; a < 3; a++) { if (Math.abs(cb.min[a] - bb.min[a]) < 1e-4) open++; if (Math.abs(cb.max[a] - bb.max[a]) < 1e-4) open++; }
          assert.equal(open, 1, `box is open on one side (${make}, ${axis})`);
        }
        const mv = k._internals.model.volume();
        const intr = Bd[0].m.add(Bd[1].m).intersect(k._internals.model).volume();
        assert.ok(intr < Math.max(0.05, mv * 1e-4), 'cast halves leave the model free');
      }
    }
  });

  test(`open mold is sound: ${name}`, () => {
    const k = load(name);
    k.generate({ type: 'open1', make: 'direct' });
    const [A] = parts(k);
    single(A, name);
    const model = k._internals.model;
    assert.ok(A.m.intersect(model).volume() < Math.max(0.05, model.volume() * 2e-3), 'mold leaves the model free');
    k.generate({ type: 'open1', make: 'silicone' });
    const box = parts(k)[0], body = bodies(k)[0];
    single(box, name);
    assert.ok(overlap(box, body) < 0.05);
    const gap = bbVol(box.m) - box.m.volume() - body.m.volume();
    assert.ok(Math.abs(gap) < bbVol(box.m) * 1e-4 + 0.5, `pour box + mold form a solid block (gap ${gap.toFixed(3)})`);
  });

  for (const axis of ['x', 'y']) {
    test(`shell mold is sound: ${name}, seam ${axis}`, () => {
      const k = load(name);
      const r = k.generate({ type: 'shell', splitAxis: axis });
      const P = parts(k), Bd = bodies(k);
      const all = [...P, ...Bd];
      for (const p of P) single(p, `${name} shell ${axis}`);
      for (let i = 0; i < all.length; i++) {
        for (let j = i + 1; j < all.length; j++) {
          const ov = overlap(all[i], all[j]);
          assert.ok(ov < 0.5, `${all[i].role}${all[i].id} and ${all[j].role}${all[j].id} do not overlap (${ov.toFixed(3)} mm3)`);
        }
      }
      const skin = Bd.find((b) => b.id === 'S');
      assert.ok(skin, 'silicone skin is reported');
      assert.ok(skin.m.volume() > 0);
      assert.equal(skin.m.decompose().length, 1, 'silicone skin is one piece');
      void r;
    });
  }
}

// ---------------------------------------------------------------- release: rigid parts must come apart
// A rigid part pulled along its release direction may not run into what stays behind.
const STEPS = [0.3, 1, 3, 8, 20, 60];
function collides(moving, dir, staying, tol) {
  let worst = 0;
  for (const d of STEPS) {
    const v = moving.translate([dir[0] * d, dir[1] * d, dir[2] * d]).intersect(staying).volume();
    if (v > worst) worst = v;
  }
  return worst > tol ? worst : 0;
}

for (const name of [...Object.keys(models), ...demos]) {
  test(`printed halves release where the app reports no undercut: ${name}`, () => {
    for (const axis of ['x', 'y', 'z']) {
      const k = load(name);
      const r = k.generate({ type: 'block2', make: 'direct', splitAxis: axis });
      const [A, B] = parts(k);
      const model = k._internals.model;
      const mv = model.volume();
      // What is cast: everything the closed mold leaves free around the model.
      const mold = A.m.add(B.m);
      let cast = null;
      for (const c of boxOf(mold, 0).subtract(mold).decompose()) if (c.intersect(model).volume() > mv * 0.5) cast = c;
      assert.ok(cast);
      const tol = Math.max(0.5, mv * 2e-3);
      // The halves always come apart from each other (keys).
      assert.equal(collides(A.m, A.pull, B.m, 0.05), 0, `${name} ${axis}: half A clears half B`);
      const hitA = collides(A.m, A.pull, cast, tol), hitB = collides(B.m, B.pull, cast, tol);
      if (r.undercut.fraction < 0.004) {
        assert.equal(hitA, 0, `${name} ${axis}: half A pulls off the casting (${hitA.toFixed(2)} mm3)`);
        assert.equal(hitB, 0, `${name} ${axis}: half B pulls off the casting (${hitB.toFixed(2)} mm3)`);
      } else if (r.undercut.fraction > 0.08) {
        assert.ok(hitA + hitB > 0, `${name} ${axis}: reported undercut (${(r.undercut.fraction * 100).toFixed(1)} %) really blocks`);
      }
    }
  });

  test(`plaster halves leave their casting box where there is no undercut: ${name}`, () => {
    for (const axis of ['x', 'z']) {
      const k = load(name);
      const r = k.generate({ type: 'block2', make: 'plaster', splitAxis: axis });
      if (r.undercut.fraction >= 0.004) continue;
      const P = parts(k), Bd = bodies(k);
      for (let i = 0; i < 2; i++) {
        const bb = P[i].m.boundingBox(), cb = Bd[i].m.boundingBox();
        let dir = null;
        for (let a = 0; a < 3; a++) {
          if (Math.abs(cb.min[a] - bb.min[a]) < 1e-4) { dir = [0, 0, 0]; dir[a] = -1; }
          if (Math.abs(cb.max[a] - bb.max[a]) < 1e-4) { dir = [0, 0, 0]; dir[a] = 1; }
        }
        const hit = collides(Bd[i].m, dir, P[i].m, Math.max(0.5, Bd[i].m.volume() * 1e-4));
        assert.equal(hit, 0, `${name} ${axis}: plaster half ${Bd[i].id} slides out of its box (${hit.toFixed(2)} mm3)`);
      }
    }
  });

  test(`shell jacket slides off sideways: ${name}`, () => {
    for (const axis of ['x', 'y']) {
      for (const seamFin of ['one', 'both', 'none']) {
        const k = load(name);
        k.generate({ type: 'shell', splitAxis: axis, seamFin, masterFused: false });
        const P = parts(k), Bd = bodies(k);
        const A = P.find((p) => p.role === 'jacket' && p.id === 'A'), B = P.find((p) => p.role === 'jacket' && p.id === 'B');
        const plate = P.find((p) => p.role === 'base');
        const master = P.find((p) => p.role === 'master');
        const skin = Bd.find((b) => b.id === 'S');
        // Plate, the other half and the keys never hold a half back.
        assert.equal(collides(A.m, A.pull, plate.m, 0.05), 0, `${name} ${axis} ${seamFin}: jacket A clears the base plate`);
        assert.equal(collides(B.m, B.pull, plate.m, 0.05), 0, `${name} ${axis} ${seamFin}: jacket B clears the base plate`);
        assert.equal(collides(A.m, A.pull, B.m, 0.05), 0, `${name} ${axis} ${seamFin}: jacket halves separate`);
        // The jacket is built to slide off: it never grips the silicone or the master.
        const inside = skin.m.add(master.m);
        for (const J of [A, B]) {
          const hit = collides(J.m, J.pull, inside, Math.max(1.5, skin.m.volume() * 3e-3));
          assert.equal(hit, 0, `${name} ${axis} ${seamFin}: jacket ${J.id} slides off silicone and master (${hit.toFixed(2)} mm3)`);
        }
        // The parting fin must leave the silicone along its own slit.
        if (seamFin !== 'none') {
          const bare = k._internals; void bare;
          const kNone = load(name);
          kNone.generate({ type: 'shell', splitAxis: axis, seamFin: 'none', masterFused: false });
          const A0 = parts(kNone).find((p) => p.role === 'jacket' && p.id === 'A');
          const blade = A.m.subtract(A0.m);
          if (blade.volume() > 1) {
            const hit = collides(blade, A.pull, skin.m, Math.max(0.3, blade.volume() * 0.02));
            assert.equal(hit, 0, `${name} ${axis} ${seamFin}: the fin slides out of its slit (${hit.toFixed(2)} of ${blade.volume().toFixed(1)} mm3)`);
          }
        }
      }
    }
  });
}
