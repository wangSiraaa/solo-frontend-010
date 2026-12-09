'use strict';
// Fetches arm64 .deb packages for headless Chrome from the Debian pool without
// root, then extracts them under ~/chrome-libs/root.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const https = require('https');

const MIRROR = 'https://deb.debian.org/debian';
const WANT = [
  'libnss3', 'libnspr4', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libdbus-1-3',
  'libxcomposite1', 'libxdamage1', 'libxfixes3', 'libxrandr2', 'libgbm1',
  'libxkbcommon0', 'libasound2', 'libatspi2.0-0', 'libcups2', 'libpango-1.0-0',
  'libcairo2', 'libexpat1', 'libglib2.0-0', 'libx11-6', 'libxcb1', 'libxext6',
  'libxrender1', 'libxi6', 'libxtst6', 'libxcursor1', 'libxinerama1',
  'libdrm2', 'libwayland-server0', 'libwayland-client0', 'libwayland-egl1',
  'libfontconfig1', 'libfreetype6', 'libpixman-1-0', 'libpng16-16',
  'libharfbuzz0b', 'libfribidi0', 'libgio-2.0-0', 'libgobject-2.0-0',
  'libgdk-pixbuf-2.0-0', 'libepoxy0', 'libxkbcommon-x11-0', 'libxcb-dri3-0',
  'libxcb-render0', 'libxcb-shm0'
];
const ROOT = path.join(os.homedir(), 'chrome-libs', 'root');
const DEBDIR = path.join(os.homedir(), 'chrome-libs', 'debs');
fs.mkdirSync(DEBDIR, { recursive: true });
fs.mkdirSync(ROOT, { recursive: true });

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(get(res.headers.location));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`${res.statusCode} ${url}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function loadIndex(suite) {
  const url = `${MIRROR}/dists/${suite}/main/binary-arm64/Packages.gz`;
  const buf = zlib.gunzipSync(await get(url));
  const text = buf.toString('utf8');
  const map = new Map();
  for (const para of text.split('\n\n')) {
    if (!para) continue;
    const fields = {};
    let key = null;
    for (const line of para.split('\n')) {
      if (/^\s/.test(line)) { fields[key] += '\n' + line.trim(); }
      else {
        const i = line.indexOf(':');
        key = line.slice(0, i);
        fields[key] = line.slice(i + 1).trim();
      }
    }
    if (fields.Package) map.set(fields.Package, fields);
  }
  return map;
}

(async () => {
  const indices = await Promise.all([
    loadIndex('bookworm')
  ]);
  const lookup = (name) => {
    for (const idx of indices) if (idx.has(name)) return idx.get(name);
    return null;
  };
  const queue = [...WANT];
  const seen = new Set();
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const meta = lookup(name);
    if (!meta) { console.log('MISS', name); continue; }
    const file = path.join(DEBDIR, `${name}.deb`);
    if (!fs.existsSync(file)) {
      const url = `${MIRROR}/${meta.Filename}`;
      process.stdout.write(`get ${name} ... `);
      const deb = await get(url);
      fs.writeFileSync(file, deb);
      console.log(deb.length);
    }
  }
  console.log('downloaded', fs.readdirSync(DEBDIR).filter((f) => f.endsWith('.deb')).length, 'debs');
})().catch((e) => { console.error(e); process.exit(1); });
