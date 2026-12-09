'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const STATE_FILE = process.env.MAP_STATE_FILE
  ? path.resolve(process.env.MAP_STATE_FILE)
  : path.join(DATA_DIR, 'state.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function loadDataset() {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dataset.json'), 'utf8'));
}

function defaultState(dataset) {
  return {
    parcels: dataset.parcels.map((p) => ({
      id: p.id,
      status: 'confirmed', // curator-confirmed survey line at archive baseline
      version: 1,
      history: [
        {
          version: 1,
          status: 'confirmed',
          at: '2026-12-01T09:00:00Z',
          by: 'archive',
          note: '入馆标定基线',
          polygon: p.polygon
        }
      ]
    })),
    excerpts: [],
    seq: 0
  };
}

function loadState(dataset) {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const state = defaultState(dataset);
  saveState(state);
  return state;
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': MIME['.json'],
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_048_576) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function findParcelAt(dataset, worldPoint) {
  const { pointInPolygon } = require('./calib');
  return dataset.parcels.find((p) => pointInPolygon(worldPoint, p.polygon)) || null;
}

function createServer(options = {}) {
  const dataset = options.dataset || loadDataset();
  const state = options.state || loadState(dataset);
  // Ring buffer of image reads, used by the performance acceptance tests.
  const imageLog = [];
  const logImage = (entry) => {
    imageLog.push({ at: Date.now(), ...entry });
    if (imageLog.length > 512) imageLog.shift();
  };

  const serveFile = (res, filePath, req, extraHeaders = {}) => {
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const etag = `"${crypto.createHash('sha1').update(filePath + ':' + stat.mtimeMs + ':' + stat.size).digest('hex')}"`;
      const headers = {
        'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'cache-control': 'public, max-age=31536000, immutable',
        etag,
        ...extraHeaders
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'content-length': stat.size });
      fs.createReadStream(filePath).pipe(res);
    });
  };

  const serveMap = (res, req, eraId, level) => {
    const era = dataset.eras[eraId];
    if (!era || !era.levels[level]) {
      res.writeHead(404);
      res.end('unknown map level');
      return;
    }
    const meta = era.levels[level];
    const filePath = path.join(DATA_DIR, `${eraId}-${level}.png`);
    const stat = fs.statSync(filePath);
    const etag = `"${crypto.createHash('sha1').update(filePath + ':' + stat.mtimeMs).digest('hex')}"`;
    const cached = req.headers['if-none-match'] === etag;
    const headers = {
      'content-type': MIME['.png'],
      'cache-control': 'public, max-age=31536000, immutable',
      etag
    };
    logImage({
      era: eraId,
      level,
      cached: Boolean(cached),
      transferBytes: cached ? 0 : stat.size,
      bytes: stat.size
    });
    if (cached) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': stat.size });
    fs.createReadStream(filePath).pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname === '/api/dataset') return json(res, 200, dataset);

      if (pathname.startsWith('/maps/')) {
        const m = pathname.match(/^\/maps\/(old|new)\/(overview|hi)\.png$/);
        if (!m) {
          res.writeHead(404);
          res.end();
          return;
        }
        return serveMap(res, req, m[1], m[2]);
      }

      if (pathname === '/api/state') return json(res, 200, state);
      if (pathname === '/api/image-log' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.reset) imageLog.length = 0;
        return json(res, 200, { log: imageLog });
      }

      if (pathname === '/api/parcel/mark' && req.method === 'POST') {
        const body = await readBody(req);
        const parcel = state.parcels.find((p) => p.id === body.parcelId);
        if (!parcel) return json(res, 404, { error: 'unknown parcel' });
        // A curator re-mark first creates an independent DRAFT revision; it can
        // never travel into an excerpt until explicitly confirmed.
        const nextVersion = parcel.version + 1;
        parcel.status = 'draft';
        parcel.version = nextVersion;
        parcel.history.push({
          version: nextVersion,
          status: 'draft',
          at: new Date().toISOString(),
          by: body.by || 'curator',
          note: body.note || '馆员改标草稿',
          polygon: body.polygon || parcel.history[parcel.history.length - 1].polygon
        });
        saveState(state);
        return json(res, 200, { parcel });
      }

      if (pathname === '/api/parcel/confirm' && req.method === 'POST') {
        const body = await readBody(req);
        const parcel = state.parcels.find((p) => p.id === body.parcelId);
        if (!parcel) return json(res, 404, { error: 'unknown parcel' });
        const rev = parcel.history.find((h) => h.version === parcel.version);
        if (!rev || rev.status !== 'draft') {
          return json(res, 409, { error: 'no pending draft revision to confirm' });
        }
        rev.status = 'confirmed';
        rev.confirmedAt = new Date().toISOString();
        rev.confirmedBy = body.by || 'curator';
        parcel.status = 'confirmed';
        saveState(state);
        return json(res, 200, { parcel });
      }

      if (pathname === '/api/excerpts' && req.method === 'POST') {
        const body = await readBody(req);
        const items = [];
        const rejected = [];
        for (const want of body.parcels || []) {
          const parcel = state.parcels.find((p) => p.id === want.parcelId);
          if (!parcel) {
            rejected.push({ parcelId: want.parcelId, reason: 'unknown' });
            continue;
          }
          // Only independently confirmed parcels may enter an excerpt.
          if (parcel.status !== 'confirmed') {
            rejected.push({ parcelId: parcel.id, reason: 'draft-not-confirmed' });
            continue;
          }
          const rev = parcel.history.find((h) => h.version === parcel.version);
          items.push({
            parcelId: parcel.id,
            version: parcel.version,
            polygon: rev.polygon,
            note: want.note || ''
          });
        }
        if (!items.length) return json(res, 409, { error: 'no confirmed parcel to excerpt', rejected });
        state.seq += 1;
        const id = `EX-${String(state.seq).padStart(4, '0')}`;
        const excerpt = {
          id,
          createdAt: new Date().toISOString(),
          reader: body.reader || '读者',
          items,
          rejected,
          // Cost of reading the rasters needed to prepare this excerpt.
          issuanceImageCost: body.imageCost || { bytes: 0, transfers: 0 },
          reopenCosts: []
        };
        state.excerpts.push(excerpt);
        saveState(state);
        return json(res, 200, { excerpt });
      }

      if (pathname.startsWith('/api/excerpts/')) {
        const m = pathname.match(/^\/api\/excerpts\/(EX-\d+)(\/reopen)?$/);
        if (!m) {
          res.writeHead(404);
          res.end();
          return;
        }
        const excerpt = state.excerpts.find((e) => e.id === m[1]);
        if (!excerpt) return json(res, 404, { error: 'unknown excerpt' });
        if (m[2] && req.method === 'POST') {
          const body = await readBody(req);
          const record = {
            at: new Date().toISOString(),
            // Image bytes paid to reopen the archived excerpt for reading.
            imageCost: body.imageCost || { bytes: 0, transfers: 0 }
          };
          excerpt.reopenCosts.push(record);
          saveState(state);
          return json(res, 200, { excerpt, record });
        }
        return json(res, 200, { excerpt });
      }

      if (pathname === '/api/script-size') {
        const bytes = fs.readdirSync(PUBLIC_DIR)
          .filter((f) => f.endsWith('.js'))
          .reduce((sum, f) => sum + fs.statSync(path.join(PUBLIC_DIR, f)).size, 0);
        return json(res, 200, { bytes, limit: 147456 });
      }

      let filePath = null;
      if (pathname === '/') filePath = path.join(PUBLIC_DIR, 'index.html');
      else if (!pathname.includes('..')) filePath = path.join(PUBLIC_DIR, pathname);
      if (filePath && filePath.startsWith(PUBLIC_DIR)) return serveFile(res, filePath, req);
      res.writeHead(404);
      res.end('not found');
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  });

  server.resetState = () => {
    const fresh = defaultState(dataset);
    state.parcels = fresh.parcels;
    state.excerpts = fresh.excerpts;
    state.seq = 0;
    imageLog.length = 0;
    saveState(state);
  };
  server.imageLog = imageLog;
  server.state = state;
  server.dataset = dataset;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8088;
  createServer().listen(port, () => {
    console.log(`archive map service on http://127.0.0.1:${port}`);
  });
}

module.exports = { createServer, loadDataset, defaultState };
