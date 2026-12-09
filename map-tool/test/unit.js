'use strict';

// Unit-level invariants for the deterministic dataset, runnable without Chrome.
const assert = require('assert');
const { generate, pointInPolygon, BOUNDARY_COUNT } = require('../src/generate-data');
const C = require('../src/calib');

const ds = generate();

assert.strictEqual(ds.parcels.length, 12, '12 parcels');
assert.strictEqual(ds.boundaries.length, BOUNDARY_COUNT, '300 boundaries');
assert.strictEqual(BOUNDARY_COUNT, 300);

// Parcels tile the world: adjacent and non-overlapping.
for (let i = 0; i < ds.parcels.length; i++) {
  for (let j = i + 1; j < ds.parcels.length; j++) {
    const a = ds.parcels[i];
    const b = ds.parcels[j];
    const aCenter = centroid(a.polygon);
    const bCenter = centroid(b.polygon);
    assert.ok(!pointInPolygon(aCenter, b.polygon), `centres must not overlap: ${a.id}/${b.id}`);
    assert.ok(!pointInPolygon(bCenter, a.polygon), `centres must not overlap: ${b.id}/${a.id}`);
  }
}

// The two legal footprints straddle one boundary and land in different parcels.
const owners = ds.footprints.map((f) => f.parcelId);
assert.strictEqual(new Set(owners).size, 2, 'footprints belong to two different parcels');
assert.deepStrictEqual(owners, ['P6', 'P7']);
for (const f of ds.footprints) {
  assert.ok(pointInPolygon(f.at, ds.parcels.find((p) => p.id === f.parcelId).polygon));
}

// Per-era / per-level independent calibration: each control set fits the true
// world points with essentially zero residual because the frame is affine.
for (const [eraId, era] of Object.entries(ds.eras)) {
  for (const [levelName, level] of Object.entries(era.levels)) {
    const fit = C.fitImageToWorld(level.calibration);
    let maxErr = 0;
    for (const cp of level.calibration) {
      const [wx, wy] = C.apply(fit, cp.image);
      maxErr = Math.max(maxErr, Math.hypot(wx - cp.world[0], wy - cp.world[1]));
    }
    assert.ok(maxErr < 1e-6, `${eraId}/${levelName} calibration residual ${maxErr}`);

    // Every era landmark projects onto the same shared archive-world landmark.
    for (const cp of level.calibration) {
      const shared = ds.landmarks.find((l) => l.id === cp.id);
      assert.ok(Math.hypot(shared.world[0] - cp.world[0], shared.world[1] - cp.world[1]) < 1e-9);
    }
  }
}

// Affine round trip: invert and compose returns identity.
const sample = ds.eras.old.levels.hi.calibration[0].image;
const fwd = C.fitImageToWorld(ds.eras.old.levels.hi.calibration);
const back = C.invert(fwd);
const rt = C.apply(back, C.apply(fwd, sample));
assert.ok(Math.hypot(rt[0] - sample[0], rt[1] - sample[1]) < 1e-9);

// Boundary segments chain without gaps along each shared edge.
const byEdge = new Map();
for (const b of ds.boundaries) {
  if (!byEdge.has(b.edge)) byEdge.set(b.edge, []);
  byEdge.get(b.edge).push(b);
}
assert.ok(byEdge.size >= 31);
for (const segs of byEdge.values()) {
  let chain = 0;
  for (let i = 1; i < segs.length; i++) {
    if (Math.hypot(segs[i].from[0] - segs[i - 1].to[0], segs[i].from[1] - segs[i - 1].to[1]) < 1e-9) chain++;
  }
  assert.strictEqual(chain, segs.length - 1, 'boundary segments form a continuous chain');
}

function centroid(poly) {
  return poly.reduce((s, q) => [s[0] + q[0], s[1] + q[1]], [0, 0]).map((v) => v / poly.length);
}

console.log('unit invariants OK:',
  `${ds.parcels.length} parcels, ${ds.boundaries.length} boundaries,`,
  `${Object.keys(ds.eras).length} eras x 2 levels, footprints ${owners.join('/')}`);
