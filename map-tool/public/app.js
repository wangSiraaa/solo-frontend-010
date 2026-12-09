'use strict';
/* global MapCalib */

(function () {
  const C = MapCalib;
  const els = {};
  ['map', 'hud', 'era-old', 'era-new', 'btn-measure', 'btn-locate', 'btn-confirm-layer',
    'btn-excerpt', 'btn-remark', 'btn-confirm-mark', 'selection-info', 'marker-list',
    'excerpt-list', 'excerpt-detail', 'image-cost', 'excerpt-dialog', 'excerpt-form',
    'excerpt-options', 'excerpt-error', 'reader-name', 'toolbar'
  ].forEach((id) => { els[id] = document.getElementById(id); });
  const canvas = els.map;
  const ctx = canvas.getContext('2d');

  const state = {
    dataset: null,
    parcelState: new Map(),
    view: null, // {scale: css px per world unit, tx, ty} world -> CSS px
    measure: false,
    showConfirmLayer: false,
    activeEras: new Set(['old']),
    images: new Map(), // key era:level -> HTMLImageElement
    loadedKeys: new Set(),
    cost: new Map(), // key -> {transfer, encoded, count}
    selection: null, // parcel id
    markers: [], // {parcelId, world:[x,y], at}
    excerpts: [],
    firstMeasurableAt: 0
  };

  const key = (era, level) => `${era}:${level}`;

  function dpr() {
    return window.devicePixelRatio || 1;
  }

  function cssSize() {
    const rect = canvas.getBoundingClientRect();
    return { w: rect.width, h: rect.height };
  }

  function resizeCanvas() {
    const { w, h } = cssSize();
    const ratio = dpr();
    canvas.width = Math.max(1, Math.round(w * ratio));
    canvas.height = Math.max(1, Math.round(h * ratio));
    draw();
  }

  function worldToScreen(p) {
    const v = state.view;
    return [v.scale * p[0] + v.tx, v.scale * p[1] + v.ty];
  }

  function screenToWorld(p) {
    const v = state.view;
    return [(p[0] - v.tx) / v.scale, (p[1] - v.ty) / v.scale];
  }

  // era image pixels -> archive world, fitted from that era's own control points
  function imageToWorld(era, level) {
    const pts = state.dataset.eras[era].levels[level].calibration;
    return C.fitImageToWorld(pts);
  }

  function trackImageCost(imgKey, url) {
    const known = state.cost.get(imgKey);
    if (known) {
      known.count += 1;
      return;
    }
    const entry = { transfer: 0, encoded: 0, count: 1, url };
    state.cost.set(imgKey, entry);
    const sync = () => {
      // Entry names are absolute URLs even though we request relative paths;
      // match by suffix so transfer/encoded sizes resolve on every Chrome.
      const res = performance.getEntriesByType('resource').find((r) => r.name.endsWith(url));
      if (res) {
        entry.transfer = res.transferSize || 0; // 0 on 304 / cache revalidation
        entry.encoded = res.encodedBodySize || 0;
      }
      renderCost();
    };
    setTimeout(sync, 0);
  }

  function loadImage(era, level) {
    const k = key(era, level);
    if (state.images.has(k)) return Promise.resolve(state.images.get(k));
    const meta = state.dataset.eras[era].levels[level];
    const url = meta.url;
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        state.images.set(k, img);
        state.loadedKeys.add(k);
        trackImageCost(k, url);
        resolve(img);
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  function activeEraList() {
    return ['old', 'new'].filter((e) => state.activeEras.has(e));
  }

  async function ensureOverviewImages() {
    await Promise.all(activeEraList().map((e) => loadImage(e, 'overview')));
    draw();
  }

  async function enterMeasure() {
    if (state.measure) return;
    const t0 = performance.now();
    state.measure = true;
    els['btn-measure'].textContent = '量测中';
    els.hud.textContent = '量测模式 · 高精图层按所选年代读入';
    await Promise.all(activeEraList().map((e) => loadImage(e, 'hi')));
    state.firstMeasurableAt = performance.now() - t0;
    performance.mark('map:first-measurable', { detail: { ms: state.firstMeasurableAt } });
    draw();
  }

  function fitInitialView() {
    const { w, h } = cssSize();
    const world = state.dataset.world;
    const pad = 24;
    const scale = Math.min((w - pad * 2) / world.width, (h - pad * 2) / world.height);
    state.view = {
      scale,
      tx: (w - world.width * scale) / 2,
      ty: (h - world.height * scale) / 2
    };
  }

  function draw() {
    if (!state.dataset || !state.view) return;
    const { w, h } = cssSize();
    const ratio = dpr();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0); // all drawing below is in CSS px
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#e7e0d1';
    ctx.fillRect(0, 0, w, h);

    const level = state.measure ? 'hi' : 'overview';
    for (const era of activeEraList()) {
      const img = state.images.get(key(era, level));
      const meta = state.dataset.eras[era].levels[level];
      if (!img) continue;
      const i2w = imageToWorld(era, level);
      // screen = view ∘ (image->world) ∘ imagePoint
      const t = C.compose(
        { a: state.view.scale, b: 0, c: state.view.tx, d: 0, e: state.view.scale, f: state.view.ty },
        i2w
      );
      ctx.save();
      ctx.globalAlpha = era === 'old' ? 0.82 : 0.55;
      ctx.transform(t.a, t.d, t.b, t.e, t.c, t.f);
      ctx.drawImage(img, 0, 0, meta.width, meta.height);
      ctx.restore();
    }

    // Boundary polylines in archive-world coordinates: DPR/pan/zoom independent.
    const v = state.view;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(60, 46, 30, 0.55)';
    ctx.beginPath();
    for (const b of state.dataset.boundaries) {
      const a = worldToScreen(b.from);
      const c2 = worldToScreen(b.to);
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(c2[0], c2[1]);
    }
    ctx.stroke();

    drawParcels();
    drawMarkers();
    drawLandmarks();
  }

  function drawParcels() {
    for (const p of state.dataset.parcels) {
      const ps = state.parcelState.get(p.id) || { status: 'confirmed' };
      const pts = p.polygon.map(worldToScreen);
      ctx.beginPath();
      pts.forEach((pt, i) => (i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1])));
      ctx.closePath();
      if (state.selection === p.id) {
        ctx.fillStyle = 'rgba(58, 94, 46, 0.22)';
        ctx.fill();
      }
      ctx.setLineDash(ps.status === 'draft' ? [5, 4] : []);
      ctx.lineWidth = state.selection === p.id ? 2 : 1;
      ctx.strokeStyle = ps.status === 'draft' ? '#a9651f' : '#3a2e1e';
      ctx.stroke();
      ctx.setLineDash([]);
      const c = centroid(pts);
      ctx.fillStyle = '#2c2a26';
      ctx.font = '12px sans-serif';
      ctx.fillText(p.id, c[0] - 10, c[1] + 4);
    }
  }

  function drawMarkers() {
    for (const m of state.markers) {
      const [x, y] = worldToScreen(m.world);
      const ps = state.parcelState.get(m.parcelId) || { status: 'confirmed' };
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fillStyle = ps.status === 'draft' ? '#c97b2b' : '#2f6b2a';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    if (state.showConfirmLayer) {
      // Confirmation overlay is an absolutely positioned canvas layer; it never
      // moves the locate/excerpt buttons in the top toolbar.
      for (const p of state.dataset.parcels) {
        const ps = state.parcelState.get(p.id);
        if (!ps || ps.status !== 'confirmed') continue;
        const c = centroid(p.polygon.map(worldToScreen));
        ctx.fillStyle = 'rgba(47, 107, 42, 0.9)';
        ctx.fillRect(c[0] - 5, c[1] - 5, 10, 10);
      }
    }
  }

  function drawLandmarks() {
    // Calibration landmarks drawn from the active era's calibrated image points,
    // transformed through its own fitted affine map.
    const level = state.measure ? 'hi' : 'overview';
    for (const era of activeEraList()) {
      const meta = state.dataset.eras[era].levels[level];
      const i2w = imageToWorld(era, level);
      ctx.strokeStyle = era === 'old' ? '#b02c20' : '#27406b';
      ctx.lineWidth = 1.5;
      for (const lm of meta.landmarks) {
        const [sx, sy] = worldToScreen(C.apply(i2w, lm.image));
        ctx.beginPath();
        ctx.moveTo(sx - 6, sy);
        ctx.lineTo(sx + 6, sy);
        ctx.moveTo(sx, sy - 6);
        ctx.lineTo(sx, sy + 6);
        ctx.stroke();
      }
    }
  }

  function centroid(pts) {
    let x = 0, y = 0;
    for (const p of pts) { x += p[0]; y += p[1]; }
    return [x / pts.length, y / pts.length];
  }

  function parcelAt(cssPoint) {
    const world = screenToWorld(cssPoint);
    const hit = state.dataset.parcels.find((p) => C.pointInPolygon(world, p.polygon));
    return hit ? { parcel: hit, world } : null;
  }

  function selectParcel(parcelId, worldPoint) {
    state.selection = parcelId;
    const ps = state.parcelState.get(parcelId);
    els['selection-info'].innerHTML =
      `地块 <b>${parcelId}</b> · 状态 <span class="tag ${ps.status}">${ps.status === 'draft' ? '草稿' : '已确认'}</span> · 版本 v${ps.version}`;
    els['btn-remark'].disabled = false;
    els['btn-confirm-mark'].disabled = ps.status !== 'draft';
    if (!state.markers.some((m) => m.parcelId === parcelId)) {
      state.markers.push({ parcelId, world: worldPoint, at: Date.now() });
    }
    renderMarkers();
    draw();
  }

  function renderMarkers() {
    els['marker-list'].innerHTML = '';
    for (const m of state.markers) {
      const ps = state.parcelState.get(m.parcelId);
      const li = document.createElement('li');
      li.innerHTML = `<span>${m.parcelId}</span><span class="tag ${ps.status}">${ps.status === 'draft' ? '草稿 v' + ps.version : '已确认 v' + ps.version}</span>`;
      els['marker-list'].appendChild(li);
    }
  }

  async function remark() {
    if (!state.selection) return;
    const parcelId = state.selection;
    const res = await fetch('/api/parcel/mark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parcelId, note: '馆员改标：待复核' })
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error);
    syncParcel(data.parcel);
    selectParcelKeep(parcelId);
    draw();
  }

  async function confirmMark() {
    if (!state.selection) return;
    const parcelId = state.selection;
    const res = await fetch('/api/parcel/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parcelId })
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error);
    syncParcel(data.parcel);
    selectParcelKeep(parcelId);
    draw();
  }

  function syncParcel(p) {
    state.parcelState.set(p.id, { status: p.status, version: p.version });
  }

  function selectParcelKeep(parcelId) {
    const m = state.markers.find((x) => x.parcelId === parcelId);
    if (m) selectParcel(parcelId, m.world);
    renderMarkers();
  }

  function openExcerptDialog() {
    els['excerpt-error'].textContent = '';
    const box = els['excerpt-options'];
    box.innerHTML = '';
    for (const m of state.markers) {
      const ps = state.parcelState.get(m.parcelId);
      const label = document.createElement('label');
      label.className = 'opt';
      label.innerHTML = `<input type="checkbox" value="${m.parcelId}" ${ps.status === 'confirmed' ? 'checked' : ''} ${ps.status === 'draft' ? 'disabled' : ''}>
        地块 ${m.parcelId} <span class="tag ${ps.status}">${ps.status === 'draft' ? '草稿不可入单' : '已确认 v' + ps.version}</span>`;
      box.appendChild(label);
    }
    if (!state.markers.length) box.textContent = '请先在图上圈选地块。';
    els['excerpt-dialog'].showModal();
  }

  function currentImageCost() {
    let bytes = 0, transfers = 0;
    for (const e of state.cost.values()) {
      bytes += e.transfer;
      if (e.transfer > 0) transfers += 1;
    }
    return { bytes, transfers };
  }

  function renderCost() {
    let transfer = 0, encoded = 0;
    for (const e of state.cost.values()) {
      transfer += e.transfer;
      encoded += e.encoded;
    }
    els['image-cost'].textContent =
      `本次会话图像传输 ${transfer} 字节 / 资源解压前 ${encoded} 字节 / 载入 ${state.cost.size} 层`;
  }

  async function submitExcerpt(ev) {
    ev.preventDefault();
    const checked = [...els['excerpt-options'].querySelectorAll('input:checked')].map((i) => ({ parcelId: i.value }));
    const res = await fetch('/api/excerpts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        reader: els['reader-name'].value,
        parcels: checked,
        imageCost: currentImageCost()
      })
    });
    const data = await res.json();
    if (!res.ok) {
      els['excerpt-error'].textContent = (data.error || '开单失败') +
        (data.rejected && data.rejected.length ? '；退回：' + data.rejected.map((r) => r.parcelId).join(',') : '');
      return;
    }
    els['excerpt-dialog'].close();
    await refreshExcerpts();
    openExcerpt(data.excerpt.id, true);
  }

  function renderExcerptList() {
    els['excerpt-list'].innerHTML = '';
    for (const ex of state.excerpts) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '重开';
      btn.onclick = () => openExcerpt(ex.id, false);
      li.innerHTML = `<span>${ex.id} · ${ex.items.map((i) => i.parcelId + '@v' + i.version).join(', ')}</span>`;
      li.appendChild(btn);
      els['excerpt-list'].appendChild(li);
    }
  }

  async function refreshExcerpts() {
    const res = await fetch('/api/state');
    const s = await res.json();
    state.excerpts = s.excerpts;
    renderExcerptList();
  }

  async function openExcerpt(id, isNew) {
    const res = await fetch(`/api/excerpts/${id}/reopen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageCost: currentImageCost() })
    });
    const { excerpt, record } = await res.json();
    // Archived snapshot: parcels resolve to the version captured at issuance.
    els['excerpt-detail'].textContent =
      `${excerpt.id}\n读者：${excerpt.reader}\n地块：${excerpt.items.map((i) => `${i.parcelId}（v${i.version} 快照）`).join('、')}` +
      `\n开单图像成本：${excerpt.issuanceImageCost.bytes} 字节` +
      `\n${isNew ? '本次重开' : '再次打开'}图像成本：${record.imageCost.bytes} 字节` +
      (excerpt.rejected.length ? `\n退回草稿：${excerpt.rejected.map((r) => r.parcelId).join(',')}` : '');
  }

  // ---- pointer interaction: drag pan, wheel zoom, click parcel select ----
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    drag = { x: ev.clientX, y: ev.clientY, tx: state.view.tx, ty: state.view.ty, moved: false };
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    state.view.tx = drag.tx + dx;
    state.view.ty = drag.ty + dy;
    draw();
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    if (wasDrag || !state.measure) return;
    const rect = canvas.getBoundingClientRect();
    const hit = parcelAt([ev.clientX - rect.left, ev.clientY - rect.top]);
    if (hit) selectParcel(hit.parcel.id, hit.world);
  });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const before = screenToWorld([mx, my]);
    const factor = Math.exp(-ev.deltaY * 0.0015);
    state.view.scale = Math.min(40, Math.max(0.2, state.view.scale * factor));
    state.view.tx = mx - before[0] * state.view.scale;
    state.view.ty = my - before[1] * state.view.scale;
    draw();
  }, { passive: false });

  // ---- toolbar wiring ----
  els['era-old'].addEventListener('change', async (ev) => {
    toggleEra('old', ev.target.checked);
  });
  els['era-new'].addEventListener('change', async (ev) => {
    toggleEra('new', ev.target.checked);
  });
  async function toggleEra(era, on) {
    if (on) {
      state.activeEras.add(era);
      await loadImage(era, state.measure ? 'hi' : 'overview');
    } else {
      if (state.activeEras.size <= 1) {
        // Keep at least one era visible so the calibrated frame always exists.
        els[era === 'old' ? 'era-old' : 'era-new'].checked = true;
        return;
      }
      state.activeEras.delete(era);
    }
    draw();
  }
  els['btn-measure'].addEventListener('click', enterMeasure);
  els['btn-locate'].addEventListener('click', () => {
    // Recenter on the first calibration landmark of the primary era.
    const level = state.measure ? 'hi' : 'overview';
    const era = activeEraList()[0] || 'old';
    const i2w = imageToWorld(era, level);
    const lm = state.dataset.eras[era].levels[level].landmarks[0];
    const world = C.apply(i2w, lm.image);
    const { w, h } = cssSize();
    state.view.tx = w / 2 - world[0] * state.view.scale;
    state.view.ty = h / 2 - world[1] * state.view.scale;
    draw();
  });
  els['btn-confirm-layer'].addEventListener('click', () => {
    state.showConfirmLayer = !state.showConfirmLayer;
    els['btn-confirm-layer'].setAttribute('aria-pressed', String(state.showConfirmLayer));
    draw();
  });
  els['btn-excerpt'].addEventListener('click', openExcerptDialog);
  els['btn-remark'].addEventListener('click', remark);
  els['btn-confirm-mark'].addEventListener('click', confirmMark);
  els['excerpt-form'].addEventListener('submit', submitExcerpt);

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    // Keep the world point under the viewport center anchored across resizes,
    // including narrow window -> wide window transitions.
    const { w: ow, h: oh } = cssSize();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const { w, h } = cssSize();
      const cx = ow / 2, cy = oh / 2;
      const anchor = screenToWorld([cx, cy]);
      resizeCanvas();
      state.view.tx = w / 2 - anchor[0] * state.view.scale;
      state.view.ty = h / 2 - anchor[1] * state.view.scale;
      draw();
    }, 0);
  });

  window.__mapApp = {
    get state() { return state; },
    worldToScreen,
    screenToWorld,
    imageToWorld,
    dpr,
    draw,
    resetCost: () => state.cost.clear()
  };

  async function boot() {
    const navStart = (performance.getEntriesByType('navigation')[0] || {}).startTime || 0;
    const mark = (name) => performance.mark(`map:${name}`);
    const sinceNav = () => performance.now() - navStart;

    const [ds, ss] = await Promise.all([
      fetch('/api/dataset').then((r) => r.json()),
      fetch('/api/state').then((r) => r.json())
    ]);
    mark('data-ready');
    state.dataset = ds;
    for (const p of ss.parcels) syncParcel(p);
    state.excerpts = ss.excerpts;

    fitInitialView();          // needs dataset + canvas rect
    resizeCanvas();            // single backing-store allocation + first draw
    await ensureOverviewImages(); // overview raster is part of the first screen
    mark('first-screen');

    // The measurement surface is fully interactive now; record the cold
    // navigation budget before doing non-essential side-panel work.
    window.__bootReadyMs = sinceNav();
    window.__bootPhases = Object.fromEntries(
      performance.getEntriesByType('mark').map((m) => [m.name, Math.round(m.startTime - navStart)])
    );
    mark('ready');

    renderExcerptList();       // reuse state already fetched; no second /api/state
    renderCost();
    draw();
    mark('settled');
    window.__bootSettledMs = sinceNav();
  }

  boot();
})();
