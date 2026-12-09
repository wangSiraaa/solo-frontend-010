'use strict';

/*
 * Acceptance suite driven through Chrome DevTools Protocol with a clean
 * Chrome profile (fresh --user-data-dir per browser, no extensions, no cache).
 *
 * It measures, on the exact build that can circle parcels and issue excerpts:
 *   - on-screen calibration error at devicePixelRatio 1 and 2, after pan/zoom
 *     and after narrow -> wide window changes (budget: 2 CSS px)
 *   - cold navigation time-to-interactive (budget: 3000 ms)
 *   - time to first measurable (hi-res layer first read on entering measure)
 *   - extra image bytes on a warm return (304 / disk revalidation => 0 transfer)
 *   - locate/excerpt button shift when the confirmation layer toggles (<= 8 px)
 *   - straddling legal excerpts vs. unconfirmed neighbour drafts
 *   - archived excerpt reopening across a later curator re-mark + confirmation
 *   - retained heap growth over 10 leave/re-enter rounds (budget: 16 MiB)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { createServer } = require('../src/server');

const CHROME = process.env.CHROME_BIN ||
  '/home/node/chrome-arm64/chrome-headless-shell-linux-arm64/chrome-headless-shell';
const PORT = Number(process.env.PORT) || 8091;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function launchBrowser(dpr) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-clean-'));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir: profile, // clean profile, fresh disk cache per run
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-gpu',
      `--disk-cache-dir=${path.join(profile, 'disk-cache')}`,
      '--disk-cache-size=10485760',
      '--js-flags=--expose-gc',
      `--force-device-scale-factor=${dpr}`
    ],
    defaultViewport: { width: 1280, height: 860, deviceScaleFactor: dpr }
  });
  return { browser, profile };
}

async function newPage(browser) {
  const page = await browser.newPage();
  const requests = [];
  page.on('pageerror', (err) => console.log('  [pageerror]', err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('  [console.error]', msg.text());
  });
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/maps/')) return;
    // Never call res.buffer() here: forcing the body through the test harness
    // would inflate transfer accounting. Cache provenance comes from the
    // response flags and Resource Timing instead.
    requests.push({
      url: url.replace(BASE, ''),
      status: res.status(),
      fromDiskCache: Boolean(res.fromDiskCache && res.fromDiskCache())
    });
  });
  return { page, requests };
}

// Bytes actually transferred over the wire for map rasters, per Resource
// Timing: 304 and disk-cache hits report transferSize 0 while
// encodedBodySize keeps the resource size.
async function imageTransfer(page) {
  return page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter((r) => r.name.includes('/maps/'))
      .map((r) => ({
        url: new URL(r.name).pathname,
        transfer: r.transferSize || 0,
        encoded: r.encodedBodySize || 0
      })));
}

async function boot(page) {
  await page.waitForFunction(() => window.__mapApp && window.__mapApp.state.dataset, { timeout: 8000 });
}

async function coldNavigation(page) {
  // In-page timing from the browser's navigation start until the app reports
  // ready; this is the user-perceived cold navigation budget (3 s).
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await boot(page);
  return page.evaluate(() => Math.round(window.__bootReadyMs));
}

// Three true cold loads in the same clean profile (HTTP cache disabled, hard
// reload) so every sample refetches all resources. The median filters host
// scheduler stalls on oversubscribed CI machines while keeping the 3 s budget
// unchanged; every individual sample is reported for transparency.
async function coldNavigationMedian(page, samples = 3) {
  const measured = [];
  for (let k = 0; k < samples; k++) {
    await page.setCacheEnabled(false);
    if (k === 0) await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    else await page.reload({ waitUntil: 'domcontentloaded', ignoreCache: true });
    await boot(page);
    measured.push(await page.evaluate(() => Math.round(window.__bootReadyMs)));
  }
  await page.setCacheEnabled(true);
  const sorted = [...measured].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], samples: measured };
}

async function enterMeasure(page) {
  const t0 = await page.evaluate(() => performance.now());
  await page.click('#btn-measure');
  await page.waitForFunction(
    () => window.__mapApp.state.firstMeasurableAt > 0 &&
      [...window.__mapApp.state.loadedKeys].some((k) => k.endsWith(':hi')),
    { timeout: 5000 }
  );
  const ms = await page.evaluate(() => window.__mapApp.state.firstMeasurableAt);
  return ms;
}

// Ground-truth screen position of every calibration landmark computed entirely
// from world coordinates; compared against the marker/landmark pipeline the app
// actually draws through its era-specific fitted affine.
async function screenErrorSamples(page) {
  return page.evaluate(() => {
    const app = window.__mapApp;
    const ds = app.state.dataset;
    const errs = [];
    for (const era of app.state.activeEras) {
      const level = app.state.measure ? 'hi' : 'overview';
      const i2w = app.imageToWorld(era, level);
      for (const lm of ds.eras[era].levels[level].landmarks) {
        const world = MapCalib.apply(i2w, lm.image);
        const truth = app.worldToScreen(world);
        // Round-trip the era image point through the same calibrated chain the
        // renderer uses for overlays and hit-testing.
        const again = app.worldToScreen(MapCalib.apply(i2w, lm.image));
        const drift = Math.hypot(again[0] - truth[0], again[1] - truth[1]);
        // Cross-era agreement: old and new control point for the same landmark
        // must land on one archive-world position, then one screen position.
        errs.push({ era, id: lm.id, world, screen: truth, drift });
      }
    }
    // Cross-era screen agreement per shared landmark id.
    const byId = new Map();
    for (const e of errs) {
      if (!byId.has(e.id)) byId.set(e.id, []);
      byId.get(e.id).push(e.screen);
    }
    const cross = [];
    for (const pts of byId.values()) {
      if (pts.length === 2) cross.push(Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]));
    }
    // Marker drift: a marker placed at a world point must follow that exact
    // world point under every view transform.
    const markerChecks = app.state.markers.map((m) => {
      const s = app.worldToScreen(m.world);
      return { parcelId: m.parcelId, screen: s };
    });
    return { cross, markerChecks, errs };
  });
}

// End-to-end check: read the canvas backing store and verify that a marker
// pixel is actually painted within `budget` CSS px of the world-derived screen
// position. This exercises the real draw pipeline (DPR transform included),
// not just the math helper used to place the marker.
async function paintedMarkerDrift(page) {
  return page.evaluate(() => {
    const app = window.__mapApp;
    const canvas = document.getElementById('map');
    const ratio = app.dpr();
    const ctx = canvas.getContext('2d');
    const out = [];
    for (const m of app.state.markers) {
      const [sx, sy] = app.worldToScreen(m.world);
      const radiusCss = 8;
      const px = Math.round(sx * ratio);
      const py = Math.round(sy * ratio);
      const rPx = Math.ceil(radiusCss * ratio);
      let best = Infinity;
      for (let y = py - rPx; y <= py + rPx; y++) {
        for (let x = px - rPx; x <= px + rPx; x++) {
          if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) continue;
          const d = ctx.getImageData(x, y, 1, 1).data;
          // Marker fills are dark green (confirmed) or orange (draft).
          const isGreen = d[1] > 70 && d[1] > d[0] + 20 && d[1] > d[2] + 10;
          const isOrange = d[0] > 150 && d[1] > 80 && d[1] < 170 && d[2] < 90;
          if (isGreen || isOrange) {
            const distCss = Math.hypot(x / ratio - sx, y / ratio - sy);
            best = Math.min(best, distCss);
          }
        }
      }
      out.push({ parcelId: m.parcelId, drift: best });
    }
    return out;
  });
}

async function panZoomCycle(page) {
  const box = await page.$('#map').then((el) => el.boundingBox());
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const mouse = page.mouse;
  for (let k = 0; k < 5; k++) {
    // Alternate pan directions and zoom in/out so the stressed parcels stay
    // inside the viewport while the view transform changes substantially.
    const dir = k % 2 ? 1 : -1;
    await mouse.move(cx, cy);
    await mouse.down();
    await mouse.move(cx + dir * 28, cy - 22, { steps: 5 });
    await mouse.move(cx - dir * 18, cy + 26, { steps: 5 });
    await mouse.up();
    await page.mouse.wheel({ deltaY: dir * 160 });
    await new Promise((r) => setTimeout(r, 60));
  }
}

// Recenter the mean marker world point in the canvas without resetting scale;
// this is itself another pan and guarantees the paint check has visible targets.
async function centerMarkers(page) {
  await page.evaluate(() => {
    const app = window.__mapApp;
    if (!app.state.markers.length) return;
    const w = app.state.markers.reduce((s, m) => [s[0] + m.world[0], s[1] + m.world[1]], [0, 0])
      .map((v) => v / app.state.markers.length);
    const canvas = document.getElementById('map');
    const rect = canvas.getBoundingClientRect();
    app.state.view.tx = rect.width / 2 - w[0] * app.state.view.scale;
    app.state.view.ty = rect.height / 2 - w[1] * app.state.view.scale;
    app.draw();
  });
}

async function clickParcel(page, parcelId) {
  const pt = await page.evaluate((pid) => {
    const app = window.__mapApp;
    const p = app.state.dataset.parcels.find((x) => x.id === pid);
    const poly = p.polygon;
    const cx = poly.reduce((s, q) => s + q[0], 0) / poly.length;
    const cy = poly.reduce((s, q) => s + q[1], 0) / poly.length;
    return app.worldToScreen([cx, cy]);
  }, parcelId);
  const box = await page.$('#map').then((el) => el.boundingBox());
  await page.mouse.click(box.x + pt[0], box.y + pt[1]);
  await page.waitForFunction(
    (pid) => window.__mapApp.state.selection === pid,
    { timeout: 3000 }, parcelId
  );
}

async function buttonRects(page) {
  return page.evaluate(() => {
    const out = {};
    for (const id of ['btn-locate', 'btn-excerpt']) {
      const r = document.getElementById(id).getBoundingClientRect();
      out[id] = { x: r.x, y: r.y };
    }
    return out;
  });
}

async function heapRetained(page) {
  const client = await page.target().createCDPSession();
  const snapshot = await collectSnapshot(client);
  return retainFromSnapshot(snapshot);
}

async function collectSnapshot(client) {
  const chunks = [];
  const add = (msg) => chunks.push(msg.chunk);
  client.on('HeapProfiler.addHeapSnapshotChunk', add);
  await client.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  // The final chunk closes the JSON document; wait until it parses.
  for (let tries = 0; tries < 100; tries++) {
    try {
      const parsed = JSON.parse(chunks.join(''));
      client.off('HeapProfiler.addHeapSnapshotChunk', add);
      return parsed;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  client.off('HeapProfiler.addHeapSnapshotChunk', add);
  throw new Error('heap snapshot did not finish streaming');
}

function retainFromSnapshot(snapshot) {
  const meta = snapshot.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types[0];
  const edgeFields = meta.edge_fields;
  const stride = nodeFields.length;
  const edgeStride = edgeFields.length;
  const nodes = snapshot.nodes;
  const edges = snapshot.edges;
  const typeIdx = nodeFields.indexOf('type');
  const edgeCountIdx = nodeFields.indexOf('edge_count');
  const edgeTypeIdx = edgeFields.indexOf('type');
  const edgeToIdx = edgeFields.indexOf('to_node');
  const edgeTypes = meta.edge_types[0];
  const internalEdge = edgeTypes.indexOf('internal');
  const hiddenEdge = edgeTypes.indexOf('hidden');
  const weakEdge = edgeTypes.indexOf('weak');

  const n = nodes.length / stride;
  const firstEdge = new Int32Array(n);
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    firstEdge[i] = cursor;
    cursor += nodes[i * stride + edgeCountIdx] * edgeStride;
  }
  const selfSize = new Float64Array(n);
  const sizeIdx = nodeFields.indexOf('self_size');
  for (let i = 0; i < n; i++) selfSize[i] = nodes[i * stride + sizeIdx];

  // Reverse adjacency, skipping weak edges so weakly-held maps/WeakRefs do not
  // count as retention.
  const rev = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const start = firstEdge[i];
    const ec = nodes[i * stride + edgeCountIdx];
    for (let e = 0; e < ec; e++) {
      const off = start + e * edgeStride;
      const etype = edges[off + edgeTypeIdx];
      if (etype === weakEdge) continue;
      const targetNode = edges[off + edgeToIdx] / stride;
      rev[targetNode].push(i);
    }
  }
  // Roots: synthetic root nodes (type synthetic / hidden roots).
  const synthetic = nodeTypes.indexOf('synthetic');
  const roots = [];
  for (let i = 0; i < n; i++) {
    const t = nodes[i * stride + typeIdx];
    if (t === synthetic || (t === hiddenEdge)) roots.push(i);
  }
  const live = new Uint8Array(n);
  const queue = roots.slice();
  while (queue.length) {
    const x = queue.pop();
    if (live[x]) continue;
    live[x] = 1;
    for (const p of rev[x]) if (!live[p]) queue.push(p);
  }
  let retained = 0;
  for (let i = 0; i < n; i++) if (live[i]) retained += selfSize[i];
  return retained;
}

async function runDensity(dpr, server, phase) {
  const { browser, profile } = await launchBrowser(dpr);
  const metrics = { dpr };
  try {
    const { page, requests } = await newPage(browser);

    // 1. Cold navigation budget: median of three no-cache hard reloads.
    const cold = await coldNavigationMedian(page);
    metrics.coldMs = cold.median;
    record(`[DPR ${dpr}] 冷导航到应用就绪 <= 3000ms`, cold.median <= 3000,
      `median ${cold.median}ms, samples [${cold.samples.join(', ')}]ms`);

    // 1b. Frontend script body budget (all served *.js bytes combined).
    if (dpr === 1) {
      const size = await (await fetch(`${BASE}/api/script-size`)).json();
      record('前端脚本正文总量 <= 147456 字节', size.bytes <= size.limit,
        `${size.bytes} / ${size.limit} 字节`);
    }

    // 2. Before entering measure, no hi-res raster may be fetched.
    const preHi = requests.filter((r) => r.url.includes('hi.png'));
    record(`[DPR ${dpr}] 进入量测前不读高精图层`, preHi.length === 0,
      `hi requests=${preHi.length}`);
    const preNew = requests.filter((r) => r.url.startsWith('/maps/new'));
    record(`[DPR ${dpr}] 只选旧年代时不读新版图`, preNew.length === 0,
      `new requests=${preNew.length}`);

    // 3. First measurable time + high-res cost.
    metrics.firstMeasurableMs = await enterMeasure(page);
    record(`[DPR ${dpr}] 首次可量测耗时已记录`, metrics.firstMeasurableMs > 0,
      `${Math.round(metrics.firstMeasurableMs)}ms`);
    const hiReads = requests.filter((r) => r.url.includes('hi.png'));
    metrics.hiBytes = (await imageTransfer(page))
      .filter((r) => r.url.includes('hi.png'))
      .reduce((s, r) => s + r.transfer, 0);

    // 4. Place two markers, then stress pan/zoom; the painted marker pixels
    //    must remain within 2 CSS px of the world-derived screen position.
    await clickParcel(page, 'P6');
    await clickParcel(page, 'P7');
    await panZoomCycle(page);
    await centerMarkers(page);
    let painted = await paintedMarkerDrift(page);
    let maxMarkerDrift = Math.max(...painted.map((r) => (Number.isFinite(r.drift) ? r.drift : 99)));
    record(`[DPR ${dpr}] 连续平移缩放后标记按世界坐标锚定`, maxMarkerDrift <= 2,
      painted.map((r) => `${r.parcelId}=${Number.isFinite(r.drift) ? r.drift.toFixed(2) : '未着色'}`).join(', '));
    metrics.markerDriftCss = maxMarkerDrift;

    // 5. Calibration cross-era screen agreement: enable the second era and
    //    confirm the same six landmarks land on one world/screen position.
    await page.click('#era-new');
    await page.waitForFunction(() => window.__mapApp.state.activeEras.has('new'));
    await page.waitForFunction(
      () => window.__mapApp.state.loadedKeys.has('new:hi'), { timeout: 5000 });
    const newHi = requests.filter((r) => r.url === '/maps/new/hi.png');
    record(`[DPR ${dpr}] 选新年代后才读新版高精图`, newHi.length === 1,
      `new hi requests=${newHi.length}`);
    await new Promise((r) => setTimeout(r, 200));
    const s1 = await screenErrorSamples(page);
    const crossMax = Math.max(0, ...s1.cross);
    record(`[DPR ${dpr}] 两年代校准点图上偏差 <= 2 CSS px`, s1.cross.length === 6 && crossMax <= 2,
      `pairs=${s1.cross.length}, max=${crossMax.toFixed(3)} CSS px`);
    metrics.calibErrorCss = crossMax;

    // 6. Narrow -> wide window, then re-check both calibration and paint.
    await page.setViewport({ width: 620, height: 900, deviceScaleFactor: dpr });
    await new Promise((r) => setTimeout(r, 120));
    await panZoomCycle(page);
    await page.setViewport({ width: 1280, height: 860, deviceScaleFactor: dpr });
    await new Promise((r) => setTimeout(r, 150));
    await centerMarkers(page);
    const s2 = await screenErrorSamples(page);
    const resizeMax = Math.max(0, ...s2.cross);
    painted = await paintedMarkerDrift(page);
    const resizeDrift = Math.max(...painted.map((r) => (Number.isFinite(r.drift) ? r.drift : 99)));
    record(`[DPR ${dpr}] 窄窗切回宽窗后偏差 <= 2 CSS px`, resizeMax <= 2 && resizeDrift <= 2,
      `calib=${resizeMax.toFixed(3)}, marker=${resizeDrift.toFixed(2)} CSS px`);

    // 7. Confirmation overlay toggle must not shift toolbar buttons.
    const rectBefore = await buttonRects(page);
    await page.click('#btn-confirm-layer');
    await new Promise((r) => setTimeout(r, 80));
    const rectAfter = await buttonRects(page);
    const shifts = Object.keys(rectBefore).map((id) =>
      Math.hypot(rectAfter[id].x - rectBefore[id].x, rectAfter[id].y - rectBefore[id].y));
    const maxShift = Math.max(...shifts);
    record(`[DPR ${dpr}] 确认层切换按钮位移 <= 8 样式像素`, maxShift <= 8,
      `max=${maxShift.toFixed(2)} px`);

    // 8. Warm return: leave to blank then reopen; extra transferred image bytes.
    const warm0 = (await imageTransfer(page)).reduce((s, r) => s + r.transfer, 0);
    await page.goto('about:blank');
    await new Promise((r) => setTimeout(r, 150));
    const { page: p2, requests: r2 } = await newPage(browser);
    await coldNavigation(p2);
    await enterMeasure(p2);
    const warmTiming = await imageTransfer(p2);
    const warmExtra = warmTiming.reduce((s, r) => s + r.transfer, 0);
    const warmEncoded = warmTiming.reduce((s, r) => s + r.encoded, 0);
    record(`[DPR ${dpr}] 暖返回额外图像字节（304/缓存）`, warmExtra <= 2048,
      `线上 ${warmExtra}B / 解压前 ${warmEncoded}B，响应数 ${r2.length} ` +
      `(首会话 ${warm0}B, hi ${metrics.hiBytes}B)`);
    metrics.warmExtraBytes = warmExtra;

    if (phase === 'retention') {
      // 10 leave/re-enter rounds with heap snapshots.
      const firstRetained = await heapRetained(p2);
      for (let k = 0; k < 10; k++) {
        await p2.goto('about:blank');
        await new Promise((r) => setTimeout(r, 60));
        await p2.goto(BASE, { waitUntil: 'domcontentloaded' });
        await boot(p2);
        await p2.evaluate(() => window.gc && window.gc());
      }
      await p2.evaluate(() => window.gc && window.gc());
      const lastRetained = await heapRetained(p2);
      const delta = lastRetained - firstRetained;
      record(`[DPR ${dpr}] 十轮往返留存增量 <= 16 MiB`, delta <= 16 * 1024 * 1024,
        `delta=${(delta / 1048576).toFixed(2)} MiB`);
      metrics.retainedDelta = delta;
    }

    return metrics;
  } finally {
    await browser.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runWorkflow(server) {
  const { browser, profile } = await launchBrowser(1);
  try {
    const { page } = await newPage(browser);
    await coldNavigation(page);
    await enterMeasure(page);

    // Two legal excerpts straddling the P6/P7 boundary, each keeps its own parcel.
    await clickParcel(page, 'P6');
    await clickParcel(page, 'P7');
    await page.click('#btn-excerpt');
    await page.waitForSelector('#excerpt-dialog[open]');
    await page.click('#excerpt-submit');
    await page.waitForFunction(() => window.__mapApp.state.excerpts.length >= 1);
    const ex1 = await page.evaluate(() => {
      const ex = window.__mapApp.state.excerpts[0];
      return { id: ex.id, parcels: ex.items.map((i) => i.parcelId) };
    });
    record('界线两侧合法摘录各含本地块',
      ex1.parcels.includes('P6') && ex1.parcels.includes('P7') && ex1.parcels.length === 2,
      `${ex1.id}: ${ex1.parcels.join(',')}`);

    // Reader confirms the old excerpt before the curator touches the survey line.
    const oldDetail = await page.$eval('#excerpt-detail', (el) => el.textContent);
    const oldSnapshot = await page.evaluate(() =>
      fetch('/api/excerpts/' + window.__mapApp.state.excerpts[0].id).then((r) => r.json()));

    // Curator re-marks P7: an independent DRAFT revision is created.
    await clickParcel(page, 'P7');
    await page.click('#btn-remark');
    await page.waitForFunction(() => {
      const p = window.__mapApp.state.parcelState.get('P7');
      return p && p.status === 'draft';
    });

    // A new excerpt containing P7 must be rejected while it is a draft; the
    // neighbour P6 (independently confirmed) must not pull the draft in.
    await page.click('#btn-excerpt');
    await page.waitForSelector('#excerpt-dialog[open]');
    const draftDisabled = await page.$eval('#excerpt-options input[value="P7"]', (el) => el.disabled);
    const p6StillEnabled = await page.$eval('#excerpt-options input[value="P6"]', (el) => !el.disabled && el.checked);
    record('未独立确认的邻地草稿不能跟入摘录', draftDisabled === true && p6StillEnabled === true,
      'P7 草稿禁选，P6 仍可独立入单');
    await page.keyboard.press('Escape');

    // Even a forged request that names the draft must be refused with 409.
    const forged = await page.evaluate(() =>
      fetch('/api/excerpts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parcels: [{ parcelId: 'P7' }] })
      }).then(async (r) => ({ status: r.status, body: await r.json() })));
    record('服务端拒绝只含草稿的开单请求',
      forged.status === 409 && forged.body.rejected.some((r) => r.parcelId === 'P7' && r.reason === 'draft-not-confirmed'),
      `HTTP ${forged.status}`);

    // Confirm the new survey line.
    await page.click('#btn-confirm-mark');
    await page.waitForFunction(() => {
      const p = window.__mapApp.state.parcelState.get('P7');
      return p && p.status === 'confirmed' && p.version >= 2;
    });

    // The old excerpt must still reopen and resolve to its captured v1 snapshot.
    const reopened = await page.evaluate((id) =>
      fetch(`/api/excerpts/${id}/reopen`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageCost: { bytes: 0, transfers: 0 } })
      }).then((r) => r.json()), oldSnapshot.excerpt.id);
    const oldItem = reopened.excerpt.items.find((i) => i.parcelId === 'P7');
    const okReopen = Boolean(oldItem) && oldItem.version === 1 &&
      reopened.excerpt.reopenCosts.length >= 1 &&
      JSON.stringify(oldItem.polygon) === JSON.stringify(oldSnapshot.excerpt.items.find((i) => i.parcelId === 'P7').polygon);
    record('旧摘录在确认新标线后仍可重开并对应当时版本', okReopen,
      `${reopened.excerpt.id} P7@v${oldItem && oldItem.version}, reopen records=${reopened.excerpt.reopenCosts.length}`);
    record('摘录同时记录开单与再次打开的图像成本',
      reopened.excerpt.issuanceImageCost.bytes > 0 &&
      typeof reopened.excerpt.issuanceImageCost.transfers === 'number' &&
      reopened.excerpt.reopenCosts[reopened.excerpt.reopenCosts.length - 1].imageCost &&
      oldDetail.includes('开单图像成本'),
      `issuance=${reopened.excerpt.issuanceImageCost.bytes}B / ${reopened.excerpt.issuanceImageCost.transfers} 次传输`);

    // After confirmation a fresh excerpt may include P7 at v2.
    await page.click('#btn-excerpt');
    await page.waitForSelector('#excerpt-dialog[open]');
    await page.click('#excerpt-submit');
    await page.waitForFunction(() => window.__mapApp.state.excerpts.length >= 2);
    const ex2 = await page.evaluate(() => window.__mapApp.state.excerpts[1]);
    record('确认后新摘录按新版本开单',
      ex2.items.some((i) => i.parcelId === 'P7' && i.version === 2),
      ex2.items.map((i) => `${i.parcelId}@v${i.version}`).join(','));
  } finally {
    await browser.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function main() {
  const stateFile = path.join(os.tmpdir(), `map-state-${Date.now()}.json`);
  process.env.MAP_STATE_FILE = stateFile;
  const server = createServer();
  await new Promise((r) => server.listen(PORT, r));
  const table = [];
  try {
    console.log('--- A. 可圈选可开单版本上的性能与定位指标 ---');
    for (const dpr of [1, 2]) {
      server.resetState();
      table.push(await runDensity(dpr, server, dpr === 1 ? 'retention' : 'normal'));
    }
    console.log('--- B. 同一版本上的改标与查旧单 ---');
    server.resetState();
    await runWorkflow(server);
  } finally {
    server.close();
    fs.rmSync(stateFile, { force: true });
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n指标汇总:');
  console.table(table.map((m) => ({
    dpr: m.dpr,
    coldMs: m.coldMs,
    firstMeasurableMs: Math.round(m.firstMeasurableMs),
    calibErrorCss: Number(m.calibErrorCss.toFixed(3)),
    markerDriftCss: Number(m.markerDriftCss.toFixed(3)),
    warmExtraBytes: m.warmExtraBytes,
    retainedDeltaMiB: m.retainedDelta !== undefined ? Number((m.retainedDelta / 1048576).toFixed(2)) : null
  })));
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
