'use strict';

// Builds the deterministic demonstration dataset:
//   - one reference world (archive survey frame), 400 x 300 units
//   - 12 adjacent parcels on a 4 x 3 grid
//   - exactly 300 boundary line segments, each with era-specific surveyed ends
//   - two eras (1936 / 1952), each with its own calibration control points
//   - two legal excerpts whose footprints sit on opposite sides of one boundary
const fs = require('fs');
const path = require('path');
const { makeRng } = require('./rng');
const { renderPng } = require('./png');

const COLS = 4;
const ROWS = 3;
const WORLD_W = 400;
const WORLD_H = 300;
const CELL_W = WORLD_W / COLS;
const CELL_H = WORLD_H / ROWS;
const BOUNDARY_COUNT = 300;

// Era survey frames: independent affine world -> image-pixel transforms.
// The deformation is exactly affine so the archive's own control points can
// calibrate it with zero residual; per-era rotation/scale/translation still
// differ and the two overview/hi levels carry independent calibration sets.
const ERAS = {
  old: {
    id: 'old',
    year: 1936,
    label: '1936 年旧档图层',
    seed: 19360117,
    overview: { scale: 2, theta: 0.012, tx: 42, ty: 30, width: 860, height: 660 },
    hi: { scale: 4, theta: 0.012, tx: 84, ty: 60, width: 1720, height: 1320 }
  },
  new: {
    id: 'new',
    year: 1952,
    label: '1952 年新测图层',
    seed: 19520308,
    overview: { scale: 2, theta: -0.01, tx: 26, ty: 46, width: 860, height: 660 },
    hi: { scale: 4, theta: -0.01, tx: 52, ty: 92, width: 1720, height: 1320 }
  }
};

function affine(level) {
  const c = Math.cos(level.theta) * level.scale;
  const s = Math.sin(level.theta) * level.scale;
  return {
    apply(x, y) {
      return [c * x - s * y + level.tx, s * x + c * y + level.ty];
    }
  };
}

function gridVertices(rng) {
  // Shared perturbed vertices keep neighbouring parcels exactly adjacent.
  const v = [];
  for (let j = 0; j <= ROWS; j++) {
    v[j] = [];
    for (let i = 0; i <= COLS; i++) {
      const onBorder = i === 0 || j === 0 || i === COLS || j === ROWS;
      const dx = onBorder ? 0 : rng.range(-14, 14);
      const dy = onBorder ? 0 : rng.range(-10, 10);
      v[j][i] = [i * CELL_W + dx, j * CELL_H + dy];
    }
  }
  return v;
}

function buildEdges(verts) {
  const edges = [];
  for (let j = 0; j <= ROWS; j++) {
    for (let i = 0; i < COLS; i++) edges.push({ kind: 'h', a: verts[j][i], b: verts[j][i + 1] });
  }
  for (let i = 0; i <= COLS; i++) {
    for (let j = 0; j < ROWS; j++) edges.push({ kind: 'v', a: verts[j][i], b: verts[j + 1][i] });
  }
  return edges; // 16 horizontal + 15 vertical = 31 shared edges
}

function subdivide(edges, total) {
  // 300 = 21 * 10 + 10 * 9
  const ten = total - edges.length * 9; // 21 edges get 10 segments
  const plan = edges.map((_, idx) => (idx < ten ? 10 : 9));
  const segments = [];
  edges.forEach((edge, eIdx) => {
    const n = plan[eIdx];
    let prev = edge.a;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const cur = k === n ? edge.b : [
        edge.a[0] + (edge.b[0] - edge.a[0]) * t,
        edge.a[1] + (edge.b[1] - edge.a[1]) * t
      ];
      segments.push({ edge: eIdx, from: prev, to: cur });
      prev = cur;
    }
  });
  return segments;
}

function eraSurveyPoint(era, levelName, x, y) {
  // Pure deterministic affine survey frame: control points calibrate exactly,
  // while eras and resolution levels keep independent frames.
  return affine(era[levelName]).apply(x, y);
}

function pointInPolygon(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const hit = yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function generate() {
  const worldRng = makeRng(20260101);
  const verts = gridVertices(worldRng);
  const edges = buildEdges(verts);
  const worldSegments = subdivide(edges, BOUNDARY_COUNT);
  if (worldSegments.length !== BOUNDARY_COUNT) throw new Error('boundary count mismatch');

  const parcels = [];
  for (let j = 0; j < ROWS; j++) {
    for (let i = 0; i < COLS; i++) {
      const id = `P${j * COLS + i + 1}`;
      const polygon = [verts[j][i], verts[j][i + 1], verts[j + 1][i + 1], verts[j + 1][i]];
      parcels.push({ id, index: j * COLS + i, col: i, row: j, polygon });
    }
  }

  // Six stable landmarks used as independent calibration control points per era.
  const landmarks = [];
  const lmRng = makeRng(99173);
  for (let k = 0; k < 6; k++) {
    landmarks.push({
      id: `L${k + 1}`,
      world: [lmRng.range(40, WORLD_W - 40), lmRng.range(40, WORLD_H - 40)]
    });
  }

  // Two legal excerpt footprints straddling the shared edge between P6 and P7
  // (interior vertical edge at col boundary i=2, row j=1).
  const edgeA = verts[1][2];
  const edgeB = verts[2][2];
  const mid = [(edgeA[0] + edgeB[0]) / 2, (edgeA[1] + edgeB[1]) / 2];
  const footprints = [
    { id: 'F-LEFT', at: [mid[0] - 1.2, mid[1]] },
    { id: 'F-RIGHT', at: [mid[0] + 1.2, mid[1]] }
  ];
  for (const f of footprints) {
    const owner = parcels.find((p) => pointInPolygon(f.at, p.polygon));
    if (!owner) throw new Error(`footprint ${f.id} landed outside every parcel`);
    f.parcelId = owner.id;
  }
  const leftParcel = parcels.find((p) => p.id === footprints[0].parcelId);
  const rightParcel = parcels.find((p) => p.id === footprints[1].parcelId);
  if (leftParcel.id === rightParcel.id) throw new Error('straddle footprints must belong to different parcels');

  const eraOut = {};
  for (const era of Object.values(ERAS)) {
    const entry = {
      id: era.id,
      year: era.year,
      label: era.label,
      levels: {}
    };
    for (const levelName of ['overview', 'hi']) {
      const calibration = landmarks.map((lm) => ({
        id: lm.id,
        world: lm.world,
        image: eraSurveyPoint(era, levelName, lm.world[0], lm.world[1])
      }));
      const eraParcels = parcels.map((p) => ({
        id: p.id,
        imagePolygon: p.polygon.map(([x, y]) => eraSurveyPoint(era, levelName, x, y))
      }));
      const eraLines = worldSegments.map((seg, idx) => ({
        id: `B${idx + 1}`,
        edge: seg.edge,
        from: eraSurveyPoint(era, levelName, seg.from[0], seg.from[1]),
        to: eraSurveyPoint(era, levelName, seg.to[0], seg.to[1])
      }));
      entry.levels[levelName] = {
        width: era[levelName].width,
        height: era[levelName].height,
        calibration,
        parcels: eraParcels,
        lines: eraLines,
        landmarks: calibration.map((c) => ({ id: c.id, image: c.image }))
      };
    }
    eraOut[era.id] = entry;
  }

  const dataset = {
    schemaVersion: 1,
    generatedAt: '2026-12-09',
    world: { width: WORLD_W, height: WORLD_H, units: 'archive-metre' },
    parcels: parcels.map(({ id, index, col, row, polygon }) => ({ id, index, col, row, polygon })),
    boundaries: worldSegments.map((seg, idx) => ({
      id: `B${idx + 1}`,
      edge: seg.edge,
      from: seg.from,
      to: seg.to
    })),
    landmarks,
    footprints,
    eras: eraOut
  };
  return dataset;
}

function writeRasters(dataset, dir) {
  for (const era of Object.values(ERAS)) {
    for (const levelName of ['overview', 'hi']) {
      const level = dataset.eras[era.id].levels[levelName];
      const png = renderPng(level.width, level.height, (px, py) => {
        // Paper tint with faint grid; drawn in the era's own image frame.
        const shade = 232 + ((Math.floor(px / 24) + Math.floor(py / 24)) % 2) * 4;
        return [shade, shade - 4, shade - 12, 255];
      }, level, era.id, levelName);
      const file = path.join(dir, `${era.id}-${levelName}.png`);
      fs.writeFileSync(file, png);
      level.url = `/maps/${era.id}/${levelName}.png`;
      level.bytes = png.length;
    }
  }
}

if (require.main === module) {
  const dir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  const dataset = generate();
  writeRasters(dataset, dir);
  fs.writeFileSync(path.join(dir, 'dataset.json'), JSON.stringify(dataset));
  const summary = {
    parcels: dataset.parcels.length,
    boundaries: dataset.boundaries.length,
    footprints: dataset.footprints.map((f) => `${f.id}->${f.parcelId}`),
    rasters: Object.values(dataset.eras).flatMap((e) =>
      Object.entries(e.levels).map(([lvl, l]) => `${e.id}/${lvl}:${l.bytes}B`))
  };
  console.log(JSON.stringify(summary, null, 2));
}

module.exports = { generate, ERAS, pointInPolygon, BOUNDARY_COUNT };
