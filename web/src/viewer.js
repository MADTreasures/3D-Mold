// three.js scene: model, mold parts, cast bodies, exploded / print-layout views.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

const COLORS = {
  model: 0xff8a3d,
  A: 0x5aa9e6, B: 0x6fd3a8, C: 0xb9a6f5, D: 0xf2a65a, E: 0xe86a8a, F: 0x5ad1d8, G: 0xc9d65a, H: 0xa08cf0, I: 0xd9a05a, M: 0xff8a3d, S: 0xff8fc0, K1: 0xe8c95a, K2: 0xe8c95a,
  cast: 0xff8fc0,
  undercut: 0xff3b47,
};

function geometryOf(mesh) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
  g.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.localClippingEnabled = true;
    this.renderer.setClearColor(0x0f1216, 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 5000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(140, -170, 120);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.rotateSpeed = 0.9;
    this.controls.zoomSpeed = 1.1;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => { this.dirty = true; });

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x2a3040, 1.15));
    const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(1.2, -1.6, 2.4);
    const fill = new THREE.DirectionalLight(0xbfd4ff, 0.7); fill.position.set(-2, 1.5, 0.8);
    // Lights follow the camera so the lit side always faces the viewer.
    this.lightRig = new THREE.Group();
    this.lightRig.add(key, fill);
    this.scene.add(this.lightRig);

    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.bed = new THREE.Group();
    this.scene.add(this.bed);
    this.bedSize = [220, 220];
    this._buildBed();

    this.clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this.section = false;
    this.mode = 'assembly';
    this.explode = 0;
    this.hidden = new Set();
    this.modelMesh = null;
    this.items = []; // {key, kind, id, role, mesh, pull, layout, center}
    this.seamMesh = null;
    this.showUndercut = false;
    this.undercutFlags = null;
    this.pad = { top: 0, bottom: 0 };
    this.seamPlane = null;
    this.seamVisible = false;
    this.dirty = true;
    this.resize();
    const loop = () => {
      this._raf = requestAnimationFrame(loop);
      const moved = this.controls.update();
      if (moved || this.dirty) {
        this.lightRig.quaternion.copy(this.camera.quaternion);
        this.renderer.render(this.scene, this.camera);
        this.dirty = false;
      }
    };
    loop();
  }

  _buildBed() {
    this.bed.clear();
    const [bx, by] = this.bedSize;
    const size = Math.max(bx, by);
    const div = Math.round(size / 10);
    const grid = new THREE.GridHelper(size, div, 0x3a4350, 0x232a33);
    grid.rotation.x = Math.PI / 2;
    grid.scale.set(bx / size, 1, by / size);
    grid.position.z = -0.02;
    this.bed.add(grid);
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(bx, by)), new THREE.LineBasicMaterial({ color: 0x4a5564 }));
    edge.position.z = -0.02;
    this.bed.add(edge);
  }

  setBed(size) { this.bedSize = [size[0] || 220, size[1] || 220]; this._buildBed(); this.dirty = true; }

  resize() {
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this._offset();
    this.dirty = true;
  }

  /** Screen space (CSS px) covered by overlays at the top and bottom of the canvas. */
  setPadding(top, bottom) {
    if (this.pad.top === top && this.pad.bottom === bottom) return;
    this.pad = { top, bottom };
    this._offset();
    this.dirty = true;
  }

  _offset() {
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    // Shift the picture so the scene is centred in the free area between the overlays.
    const dy = (this.pad.top - this.pad.bottom) / 2;
    if (Math.abs(dy) > 1 && h > this.pad.top + this.pad.bottom + 80) this.camera.setViewOffset(w, h, 0, -dy, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  /** seam: {axis, pos} in world coordinates; shows a translucent parting plane. */
  showSeam(seam, visible, seam2) {
    this.seamVisible = !!visible;
    if (this.seamPlane) {
      this.seamPlane.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
      this.scene.remove(this.seamPlane); this.seamPlane = null;
    }
    if (!seam || !this.seamVisible || !this.modelMesh || this.mode === 'print') { this.dirty = true; return; }
    this.seamPlane = new THREE.Group();
    this._seamSheet(seam);
    if (seam2 && seam2.fan) for (const d of seam2.fan.rays) this._fanSheet(seam2.fan.at, d);
    else if (seam2) this._seamSheet(seam2);
    this.scene.add(this.seamPlane);
    this.dirty = true;
  }
  /** An upright seam from the point `at` (world x, y) outwards in the horizontal direction `d`. */
  _fanSheet(at, d) {
    const bb = this.modelMesh.geometry.boundingBox;
    const size = bb.getSize(new THREE.Vector3());
    const c = bb.getCenter(new THREE.Vector3());
    const len = Math.hypot(size.x, size.y) * 0.625 + 6;
    const geo = new THREE.PlaneGeometry(len, size.z * 1.25 + 12);
    geo.translate(len / 2, 0, 0);
    geo.rotateX(Math.PI / 2); geo.rotateZ(Math.atan2(d[1], d[0])); geo.translate(at[0], at[1], c.z);
    this._addSheet(geo);
  }
  _addSheet(geo) {
    const mat = new THREE.MeshBasicMaterial({ color: 0xffd23d, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false });
    const sheet = new THREE.Mesh(geo, mat);
    sheet.renderOrder = 5;
    sheet.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0xffd23d })));
    this.seamPlane.add(sheet);
  }
  _seamSheet(seam) {
    const bb = this.modelMesh.geometry.boundingBox;
    const size = bb.getSize(new THREE.Vector3());
    const c = bb.getCenter(new THREE.Vector3());
    const m = 1.25;
    let geo;
    if (seam.axis === 'x') { geo = new THREE.PlaneGeometry(size.y * m + 12, size.z * m + 12); geo.rotateX(Math.PI / 2); geo.rotateZ(Math.PI / 2); geo.translate(seam.pos, c.y, c.z); }
    else if (seam.axis === 'y') { geo = new THREE.PlaneGeometry(size.x * m + 12, size.z * m + 12); geo.rotateX(Math.PI / 2); geo.translate(c.x, seam.pos, c.z); }
    else { geo = new THREE.PlaneGeometry(size.x * m + 12, size.y * m + 12); geo.translate(c.x, c.y, seam.pos); }
    this._addSheet(geo);
  }

  _material(color, opt = {}) {
    return new THREE.MeshStandardMaterial({
      color, roughness: 0.62, metalness: 0.04, side: THREE.DoubleSide,
      transparent: !!opt.opacity, opacity: opt.opacity || 1, depthWrite: !opt.opacity,
      vertexColors: !!opt.vertexColors,
      clippingPlanes: this.section ? [this.clipPlane] : [],
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
  }

  _dispose(mesh) {
    if (!mesh) return;
    this.root.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.dispose();
  }

  setModel(mesh) {
    this._dispose(this.modelMesh);
    this.modelMesh = null;
    this.undercutFlags = null;
    if (mesh) {
      const g = geometryOf(mesh);
      this.modelMesh = new THREE.Mesh(g, this._material(COLORS.model));
      this.modelMesh.userData.kind = 'model';
      this.root.add(this.modelMesh);
    }
    this._apply();
  }

  setUndercut(flags, show) {
    this.undercutFlags = flags || null;
    this.showUndercut = !!show;
    const m = this.modelMesh;
    if (!m) return;
    const g = m.geometry;
    if (this.undercutFlags && this.showUndercut) {
      const n = g.attributes.position.count;
      const col = new Float32Array(n * 3);
      const base = new THREE.Color(0x8d98a6), bad = new THREE.Color(COLORS.undercut);
      for (let i = 0; i < n; i++) { col[i * 3] = base.r; col[i * 3 + 1] = base.g; col[i * 3 + 2] = base.b; }
      const idx = g.index.array;
      for (let t = 0; t < this.undercutFlags.length; t++) {
        if (!this.undercutFlags[t]) continue;
        for (let k = 0; k < 3; k++) { const v = idx[t * 3 + k]; col[v * 3] = bad.r; col[v * 3 + 1] = bad.g; col[v * 3 + 2] = bad.b; }
      }
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      m.material.dispose();
      m.material = this._material(0xffffff, { vertexColors: true });
    } else {
      g.deleteAttribute('color');
      m.material.dispose();
      m.material = this._material(COLORS.model);
    }
    this._apply();
  }

  /** result: {parts:[...], bodies:[...], seam} from the kernel, or null. */
  setResult(result) {
    for (const it of this.items) this._dispose(it.mesh);
    this.items = [];
    if (result) {
      const add = (p, kind) => {
        const isCast = kind === 'cast';
        const color = isCast ? COLORS.cast : (COLORS[p.id] || 0x9aa7b4);
        const mesh = new THREE.Mesh(geometryOf(p.mesh), this._material(color, isCast ? { opacity: 0.72 } : {}));
        mesh.matrixAutoUpdate = false;
        if (isCast) mesh.renderOrder = 2;
        this.root.add(mesh);
        this.items.push({ key: kind + ':' + p.id, kind, id: p.id, role: p.role, mesh, pull: p.pull || [0, 0, 0], layout: p.layout, size: p.size });
      };
      for (const p of result.parts) add(p, 'print');
      for (const b of result.bodies) add(b, 'cast');
    }
    this.seam = result ? result.seam : null;
    this._apply();
  }

  setMode(mode) { this.mode = mode; this._apply(); }
  setExplode(f) { this.explode = f; this._apply(); }
  setHidden(key, hidden) { if (hidden) this.hidden.add(key); else this.hidden.delete(key); this._apply(); }
  isHidden(key) { return this.hidden.has(key); }

  setSection(on) {
    this.section = !!on;
    const planes = this.section ? [this.clipPlane] : [];
    this.root.traverse((o) => { if (o.material) { o.material.clippingPlanes = planes; o.material.needsUpdate = true; } });
    this._apply();
  }

  _apply() {
    const hasCast = this.items.some((i) => i.kind === 'cast');
    const hasBox = this.items.some((i) => i.role === 'box');
    const print = this.mode === 'print';
    let span = 60;
    if (this.modelMesh) {
      const bb = this.modelMesh.geometry.boundingBox;
      span = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z);
    }
    const dist = this.explode * (span * 0.9 + 25);
    for (const it of this.items) {
      const m = it.mesh;
      let visible = !this.hidden.has(it.key);
      if (print) {
        if (it.kind !== 'print') visible = false;
        m.matrix.fromArray(it.layout || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      } else {
        // Casting boxes overlap each other in the assembly; show what they produce instead.
        if (hasBox && it.role === 'box') visible = false;
        m.matrix.makeTranslation(it.pull[0] * dist, it.pull[1] * dist, it.pull[2] * dist);
      }
      m.matrixWorldNeedsUpdate = true;
      m.visible = visible;
    }
    if (this.modelMesh) {
      const fused = this.items.some((i) => i.role === 'base_master' || i.role === 'master');
      this.modelMesh.visible = !print && !this.hidden.has('model') && !(fused && !this.showUndercut);
    }
    // The bed sits under the lowest visible part (exploded parts may drop below z = 0).
    const vb = this._visibleBox();
    this.bed.position.z = vb.isEmpty() ? 0 : Math.min(0, vb.min.z);
    if (this.seamPlane) this.seamPlane.visible = !print && this.seamVisible && this.explode < 0.02;
    // Section plane: through the middle, facing the default camera side.
    if (this.section) {
      let cy = 0;
      if (print) cy = 0;
      this.clipPlane.set(new THREE.Vector3(0, 1, 0), -cy);
    }
    void hasCast;
    this.dirty = true;
  }

  _visibleBox() {
    const box = new THREE.Box3();
    const tmp = new THREE.Box3();
    const one = (mesh) => {
      if (!mesh || !mesh.visible) return;
      mesh.updateMatrixWorld(true);
      tmp.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
      box.union(tmp);
    };
    one(this.modelMesh);
    for (const it of this.items) one(it.mesh);
    return box;
  }

  fit(animate = false) {
    const box = this._visibleBox();
    if (box.isEmpty()) { box.set(new THREE.Vector3(-40, -40, 0), new THREE.Vector3(40, 40, 60)); }
    const c = box.getCenter(new THREE.Vector3());
    const r = box.getSize(new THREE.Vector3()).length() / 2 || 50;
    const fov = this.camera.fov * Math.PI / 180;
    const w = this.canvas.clientWidth || 1, hh = this.canvas.clientHeight || 1;
    const free = Math.max(0.35, (hh - this.pad.top - this.pad.bottom) / hh);
    const vfov = 2 * Math.atan(Math.tan(fov / 2) * free);
    const hfov = 2 * Math.atan(Math.tan(fov / 2) * (w / hh));
    const fit = r / Math.sin(Math.min(vfov, hfov) / 2);
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1e-6) dir.set(0.6, -0.75, 0.5);
    dir.normalize();
    this.controls.target.copy(c);
    this.camera.position.copy(c).addScaledVector(dir, fit * 1.02);
    this.camera.near = Math.max(0.1, fit / 200);
    this.camera.far = fit * 20;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    void animate;
    this.dirty = true;
  }

  view(name) {
    const d = { iso: [0.6, -0.75, 0.5], front: [0, -1, 0.0001], top: [0, -0.0001, 1], side: [1, 0, 0.0001] }[name] || [0.6, -0.75, 0.5];
    const dist = this.camera.position.distanceTo(this.controls.target);
    const v = new THREE.Vector3(...d).normalize();
    this.camera.position.copy(this.controls.target).addScaledVector(v, dist);
    this.controls.update();
    this.fit();
  }

  snapshot() {
    this.renderer.render(this.scene, this.camera);
    return this.canvas.toDataURL('image/png');
  }
}
