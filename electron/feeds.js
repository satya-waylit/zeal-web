// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT

// Docset acquisition for the Electron shell (SPEC §9, M5/M7).
//
// This is the piece the PWA cannot do directly: a docset feed and its `.tgz`
// archive live on servers that do not send permissive CORS headers, so a
// browser `fetch()` is blocked. The Electron *main* process has no CORS
// constraint, so it downloads + extracts and lays the result out as the docset
// bundle structure the registry (M3) and the OPFS service worker (M4) expect.
//
// Format reference: the feed-format fields follow the Dash docset feed format
// (Kapeli's public XML/JSON manifest), and the extraction/layout contract follows
// the .tgz/tar layout of a `.docset` bundle. The same references feeds.mjs uses,
// kept in sync so both shells agree.
//
// Feed-format fields:
//   - JSON feed: name, title, aliases, versions, revision (string→int),
//       size (int64), tarix (bool), feed_url, urls[], extra.
//   - Dash XML feed: a flat list of <name>, <version>, <url> elements.
//       The docset name defaults to the feed file name minus ".xml".

'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
// `tar` is the pinned extraction dependency (see package.json). We require it
// lazily so this module stays `node --check`-clean even before `npm install`.
function requireTar() {
  // eslint-disable-next-line global-require
  return require('tar');
}

// ---------------------------------------------------------------------------
// Paths — the shared docset-bundle contract.
//
// Electron writes docsets into the app's userData directory under `docsets/`,
// laid out EXACTLY as a Dash bundle:
//
//   <docsetsDir>/<Name>.docset/Contents/Resources/docSet.dsidx
//   <docsetsDir>/<Name>.docset/Contents/Resources/Documents/...
//   <docsetsDir>/<Name>.docset/meta.json   (written post-extract)
//
// This is the same logical tree the PWA persists in OPFS (SPEC §8.1). Both
// shells therefore agree on a single layout: the renderer/registry resolves a
// page as `<Name>.docset/Contents/Resources/Documents/<searchIndex.path>` and
// opens the index at `.../Resources/docSet.dsidx` — identical whether the bytes
// came from OPFS (PWA) or this directory (Electron). The Electron renderer can
// additionally be pointed at this directory via the `app://` / loopback layer
// in main.js (the local-HTTP-server analogue).
// ---------------------------------------------------------------------------

let _docsetsDir = path.join(os.tmpdir(), 'zeal-web-docsets');

function setDocsetsDir(dir) {
  _docsetsDir = dir;
}

function docsetsDir() {
  return _docsetsDir;
}

// ---------------------------------------------------------------------------
// Feed parsing.
// ---------------------------------------------------------------------------

// Parse a Dash XML feed (the common case for user feeds, e.g. dash-feed://).
// We avoid a heavy XML dependency: the Dash feed schema is a flat list of
// <name>, <version> and <url> elements, extractable with a tolerant regex.
function parseDashXmlFeed(feedUrl, xml) {
  const text = String(xml);

  const pick = (tag) => {
    const m = text.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? decodeXmlEntities(m[1].trim()) : undefined;
  };
  const pickAll = (tag) => {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    const out = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push(decodeXmlEntities(m[1].trim()));
    }
    return out;
  };

  // Default name from the feed file name, minus ".xml".
  let name = pick('name');
  if (!name) {
    name = path.basename(new URL(feedUrl).pathname);
    if (name.toLowerCase().endsWith('.xml')) {
      name = name.slice(0, -4);
    }
  }

  const versions = pickAll('version');
  const urls = pickAll('url');

  return normalizeMetadata({
    name,
    title: name.replace(/_/g, ' '),
    versions,
    urls,
    feed_url: feedUrl,
    tarix: false,
  });
}

// Parse a JSON feed (the dash-docs feed manifest shape).
function parseJsonFeed(feedUrl, json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json;
  return normalizeMetadata({
    name: o.name,
    title: o.title || o.name,
    aliases: Array.isArray(o.aliases) ? o.aliases : [],
    versions: Array.isArray(o.versions) ? o.versions : [],
    // revision is carried as a string in the feed; coerce to int.
    revision: o.revision != null ? parseInt(o.revision, 10) || 0 : 0,
    size: o.size != null ? Number(o.size) : 0,
    tarix: Boolean(o.tarix),
    feed_url: o.feed_url || feedUrl,
    urls: Array.isArray(o.urls) ? o.urls : [],
    extra: o.extra || {},
  });
}

function normalizeMetadata(m) {
  const name = (m.name || '').trim();
  if (!name) {
    throw new Error('Invalid docset feed: missing <name>.');
  }
  // The current version is the first entry in the feed's version list.
  const versions = m.versions || [];
  return {
    name,
    title: m.title || name,
    aliases: m.aliases || [],
    versions,
    version: versions.length > 0 ? versions[0] : '',
    revision: m.revision || 0,
    size: m.size || 0,
    tarix: Boolean(m.tarix),
    feed_url: m.feed_url || '',
    urls: (m.urls || []).filter(Boolean),
    extra: m.extra || {},
  };
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Detect feed type from URL/content and parse accordingly.
function parseFeed(feedUrl, body, contentType) {
  const looksJson =
    (contentType && /json/i.test(contentType)) ||
    /\.json(\?|$)/i.test(feedUrl) ||
    /^\s*[{[]/.test(String(body));
  return looksJson ? parseJsonFeed(feedUrl, body) : parseDashXmlFeed(feedUrl, body);
}

// ---------------------------------------------------------------------------
// Network — uses Node's global fetch (no CORS in the main process).
// ---------------------------------------------------------------------------

function normalizeFeedUrl(feedUrlOrName) {
  let s = String(feedUrlOrName || '').trim();
  if (!s) {
    throw new Error('Empty feed URL.');
  }
  // Unwrap the dash-feed:// scheme to the underlying http(s) URL.
  if (s.startsWith('dash-feed://')) {
    s = decodeURIComponent(s.slice('dash-feed://'.length));
  }
  const u = new URL(s); // throws on malformed input — input validation
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported feed protocol: ${u.protocol}`);
  }
  return u.toString();
}

async function fetchFeed(feedUrl) {
  const res = await fetch(feedUrl, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Feed download failed: HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || '';
  const body = await res.text();
  return parseFeed(feedUrl, body, contentType);
}

// Pick an archive URL: a random mirror from the feed's `urls` list.
function pickArchiveUrl(metadata) {
  const urls = metadata.urls || [];
  if (urls.length === 0) {
    throw new Error(`Feed for "${metadata.name}" lists no archive URLs.`);
  }
  return urls[Math.floor(Math.random() * urls.length)];
}

// Stream-download the archive to a temp file, emitting byte progress.
async function downloadArchive(archiveUrl, destFile, onProgress) {
  const res = await fetch(archiveUrl, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Archive download failed: HTTP ${res.status}`);
  }
  const total = Number(res.headers.get('content-length') || 0);
  let received = 0;

  const out = fs.createWriteStream(destFile);
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (!out.write(Buffer.from(value))) {
      await new Promise((r) => out.once('drain', r));
    }
    if (onProgress) onProgress({ phase: 'download', received, total });
  }
  await new Promise((resolve, reject) => {
    out.end((err) => (err ? reject(err) : resolve()));
  });
  return { received, total };
}

// ---------------------------------------------------------------------------
// Extraction.
//
// Unpacks a docset `.tgz` into the bundle layout:
//   - gunzip + untar a `.tgz`;
//   - STRIP the single leading directory inside the archive so entries like
//     `Foo.docset/Contents/...` land directly under our `<Name>.docset/` dest;
//   - reject entries that escape the destination (path-traversal guard);
//   - emit byte progress.
//
// We use the `tar` library's strip + filter + onentry hooks to do exactly this.
// ---------------------------------------------------------------------------

async function extractArchive(tgzFile, destDocsetDir, onProgress) {
  const tar = requireTar();
  await fsp.mkdir(destDocsetDir, { recursive: true });

  const destRoot = path.resolve(destDocsetDir);
  let extractedBytes = 0;

  await tar.x({
    file: tgzFile,
    cwd: destDocsetDir,
    // strip:1 == "remove the leading directory in the archive".
    strip: 1,
    // Path-traversal guard. `tar` also rejects absolute paths and `..` by
    // default; this is belt-and-suspenders.
    filter: (entryPath) => {
      const resolved = path.resolve(destRoot, entryPath);
      return resolved === destRoot || resolved.startsWith(destRoot + path.sep);
    },
    onentry: (entry) => {
      extractedBytes += entry.size || 0;
      if (onProgress) onProgress({ phase: 'extract', extracted: extractedBytes });
    },
  });

  return { extractedBytes };
}

// Write meta.json next to the bundle — the registry reads this for
// title/version/feed.
async function writeMeta(destDocsetDir, metadata) {
  const meta = {
    name: metadata.name,
    title: metadata.title,
  };
  if (metadata.version) meta.version = metadata.version;
  if (metadata.version === (metadata.versions[0] || '') && metadata.revision > 0) {
    meta.revision = String(metadata.revision);
  }
  if (metadata.feed_url) meta.feed_url = metadata.feed_url;
  if (metadata.urls.length > 0) meta.urls = metadata.urls;
  if (metadata.extra && Object.keys(metadata.extra).length > 0) meta.extra = metadata.extra;

  await fsp.writeFile(
    path.join(destDocsetDir, 'meta.json'),
    JSON.stringify(meta, null, 2),
    'utf8'
  );
}

// Sanity-check the extracted bundle matches the data model (SPEC §4).
async function verifyBundle(destDocsetDir) {
  const resources = path.join(destDocsetDir, 'Contents', 'Resources');
  const idx = path.join(resources, 'docSet.dsidx');
  try {
    await fsp.access(idx);
  } catch {
    throw new Error(
      `Extracted bundle is missing Contents/Resources/docSet.dsidx (got: ${destDocsetDir}).`
    );
  }
}

// ---------------------------------------------------------------------------
// Public API — orchestration. `onProgress` is forwarded over IPC by main.js.
// ---------------------------------------------------------------------------

// Full flow: feed -> metadata -> archive -> extract -> meta.json -> verify.
// Returns the installed bundle metadata + path.
async function downloadDocset(feedUrlOrName, onProgress = () => {}) {
  const feedUrl = normalizeFeedUrl(feedUrlOrName);

  onProgress({ phase: 'feed', feedUrl });
  const metadata = await fetchFeed(feedUrl);

  // tarix: the in-app catalog installs through the RENDERER (window.zealNative.fetchUrl
  // → feeds.mjs fetchImpl), and feeds.mjs/tarix.mjs implement tarix partial-extract
  // there — so tarix works in the desktop app via that path. This all-in-main
  // downloadDocset() is the legacy/unused fallback and still does a full extract;
  // porting tarix here too is only needed if a caller revives the main-process
  // install path (SPEC §9.2).
  if (metadata.tarix) {
    onProgress({ phase: 'note', message: 'tarix partial-extract handled in the renderer (tarix.mjs); main-process path does a full extract.' });
  }

  const archiveUrl = pickArchiveUrl(metadata);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zeal-dl-'));
  const tgzFile = path.join(tmpDir, `${metadata.name}.tgz`);

  try {
    onProgress({ phase: 'download', received: 0, total: metadata.size || 0 });
    await downloadArchive(archiveUrl, tgzFile, onProgress);

    const destDocsetDir = path.join(docsetsDir(), `${metadata.name}.docset`);
    // Replace any existing install.
    await fsp.rm(destDocsetDir, { recursive: true, force: true });

    onProgress({ phase: 'extract', extracted: 0 });
    await extractArchive(tgzFile, destDocsetDir, onProgress);

    await writeMeta(destDocsetDir, metadata);
    await verifyBundle(destDocsetDir);

    onProgress({ phase: 'done', name: metadata.name, path: destDocsetDir });
    return {
      name: metadata.name,
      title: metadata.title,
      version: metadata.version,
      path: destDocsetDir,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

// List installed docsets by reading the docsets directory's meta.json files.
async function listFeeds() {
  let entries;
  try {
    entries = await fsp.readdir(docsetsDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.endsWith('.docset')) continue;
    const dir = path.join(docsetsDir(), e.name);
    let meta = {};
    try {
      meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
      meta = { name: e.name.replace(/\.docset$/, '') };
    }
    out.push({
      name: meta.name,
      title: meta.title || meta.name,
      version: meta.version || '',
      feed_url: meta.feed_url || '',
      path: dir,
    });
  }
  return out;
}

module.exports = {
  // primary
  downloadDocset,
  listFeeds,
  // path contract
  setDocsetsDir,
  docsetsDir,
  // exposed for unit testing / reuse
  parseDashXmlFeed,
  parseJsonFeed,
  parseFeed,
  normalizeFeedUrl,
  pickArchiveUrl,
  extractArchive,
  writeMeta,
};
