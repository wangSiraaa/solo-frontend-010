'use strict';

// Affine calibration maths shared by the browser client and the Node server
// / test harness. An affine transform is encoded as
//   x' = a*x + b*y + c
//   y' = d*x + e*y + f
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MapCalib = api;
})(typeof self !== 'undefined' ? self : this, function () {
  function identity() {
    return { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 };
  }

  function apply(t, p) {
    return [t.a * p[0] + t.b * p[1] + t.c, t.d * p[0] + t.e * p[1] + t.f];
  }

  function solve3(A, b) {
    const m = A.map((row, i) => row.concat([b[i]]));
    for (let col = 0; col < 3; col++) {
      let pivot = col;
      for (let r = col + 1; r < 3; r++) {
        if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
      }
      const tmp = m[pivot];
      m[pivot] = m[col];
      m[col] = tmp;
      const piv = m[col][col];
      if (Math.abs(piv) < 1e-12) throw new Error('singular calibration matrix');
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const factor = m[r][col] / piv;
        for (let k = col; k <= 3; k++) m[r][k] -= factor * m[col][k];
      }
    }
    return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
  }

  // Least-squares fit image pixels -> archive world coordinates from the
  // era's own independent control points: [{image:[ix,iy], world:[wx,wy]}]
  function fitImageToWorld(points) {
    const ata = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const atbX = [0, 0, 0];
    const atbY = [0, 0, 0];
    for (const p of points) {
      const v = [p.image[0], p.image[1], 1];
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) ata[i][j] += v[i] * v[j];
        atbX[i] += v[i] * p.world[0];
        atbY[i] += v[i] * p.world[1];
      }
    }
    const x = solve3(ata, atbX);
    const y = solve3(ata, atbY);
    return { a: x[0], b: x[1], c: x[2], d: y[0], e: y[1], f: y[2] };
  }

  function invert(t) {
    const det = t.a * t.e - t.b * t.d;
    if (Math.abs(det) < 1e-12) throw new Error('affine is not invertible');
    const ia = t.e / det;
    const ib = -t.b / det;
    const id = -t.d / det;
    const ie = t.a / det;
    return {
      a: ia,
      b: ib,
      c: -(ia * t.c + ib * t.f),
      d: id,
      e: ie,
      f: -(id * t.c + ie * t.f)
    };
  }

  // t1 after t0: result(p) = t1(t0(p))
  function compose(t1, t0) {
    return {
      a: t1.a * t0.a + t1.b * t0.d,
      b: t1.a * t0.b + t1.b * t0.e,
      c: t1.a * t0.c + t1.b * t0.f + t1.c,
      d: t1.d * t0.a + t1.e * t0.d,
      e: t1.d * t0.b + t1.e * t0.e,
      f: t1.d * t0.c + t1.e * t0.f + t1.f
    };
  }

  function scale(s) {
    return { a: s, b: 0, c: 0, d: 0, e: s, f: 0 };
  }

  function translate(tx, ty) {
    return { a: 1, b: 0, c: tx, d: 0, e: 1, f: ty };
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

  return {
    identity, apply, fitImageToWorld, invert, compose,
    scale, translate, pointInPolygon
  };
});
