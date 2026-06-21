// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Service Worker — the web analogue of Zeal's local HttpServer
// (zeal/src/libs/core/httpserver.h). It does two jobs:
//
//   1. App-shell cache (precache + cache-first) so the whole app loads with no
//      network — the "installable, fully-offline PWA" goal of M4 (SPEC §8.3).
//   2. Docset serving: intercept fetches under the /zeal-docset/ prefix and
//      serve the bytes straight out of OPFS. This is the prefix→path mount that
//      HttpServer does (a content provider with a filesystem fallback), giving
//      the sandboxed reader <iframe> real URLs to load instead of the dev
//      server. resolveUrl() in registry.mjs builds exactly these URLs.
//
// HttpServer contract we replicate (httpserver.h):
//   - a single mount prefix (DOCSET_PREFIX) → an OPFS path;
//   - correct Content-Type per file extension;
//   - case-insensitive path resolution (Dash paths vary in case);
//   - a graceful 404 for misses (the content-provider fallback).
//
// Sandbox isolation note: the frame stays sandboxed WITHOUT allow-same-origin,
// so even though this SW is same-origin, the served docset document lands in an
// opaque (null) origin and the host cannot reach its DOM (SPEC §7). The SW being
// same-origin does NOT weaken that — sandboxing is enforced by the iframe attr,
// independent of where the bytes come from.

const CACHE_VERSION = 'zeal-shell-v9';   // tarix partial-extract: app.js gains a tarix read backend (tarix.mjs)
const DOCSET_PREFIX = '/zeal-docset/';

// Local development host? On localhost we serve the shell NETWORK-FIRST so an
// edit to app.js / index.html / styles.css shows up on the very next reload (no
// stale generation at all). In production we use stale-while-revalidate instead:
// instant + offline, self-healing within one reload. See the fetch handler.
const IS_DEV = ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(self.location.hostname);

// The app shell: everything needed to boot offline. Paths are root-relative to
// the SW scope (web/). Keep in sync with index.html's <script>/<link> graph.
const SHELL = [
    './',
    './index.html',
    './app.js',
    './registry.mjs',
    './fuzzy.mjs',
    './content.js',
    './search.mjs',
    './opfs.mjs',
    './failures.mjs',
    './import.mjs',
    './docpack.mjs',
    './feeds.mjs',
    './catalog.json',
    './styles.css',
    './fonts.css',
    './manifest.webmanifest',
    './vendor/sqlite3.mjs',
    './vendor/sqlite3.wasm',
    './vendor/icons/icon.svg',
    './vendor/icons/icon-192.png',
    './vendor/icons/icon-512.png',
    './vendor/icons/maskable-512.png',
    './vendor/fonts/ibm-plex-sans-latin-400-normal.woff2',
    './vendor/fonts/ibm-plex-sans-latin-500-normal.woff2',
    './vendor/fonts/ibm-plex-sans-latin-600-normal.woff2',
    './vendor/fonts/ibm-plex-sans-latin-700-normal.woff2',
    './vendor/fonts/ibm-plex-mono-latin-400-normal.woff2',
    './vendor/fonts/ibm-plex-mono-latin-500-normal.woff2',
    './vendor/fonts/ibm-plex-mono-latin-600-normal.woff2',
];

// Content-Type by extension — the same table HttpServer keeps.
const MIME = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    woff2: 'font/woff2',
    woff: 'font/woff',
    ttf: 'font/ttf',
    txt: 'text/plain; charset=utf-8',
    wasm: 'application/wasm',
    dsidx: 'application/octet-stream',
};
function mimeFor(path) {
    const i = path.lastIndexOf('.');
    const ext = i >= 0 ? path.slice(i + 1).toLowerCase() : '';
    return MIME[ext] || 'application/octet-stream';
}

// The @font-face stylesheet served to docset frames. Absolute SW-served URLs so
// it resolves regardless of the framed page's path depth. Mirrors fonts.css but
// points the src at /zeal-docset/__font/<file> (served from the shell cache).
function fontFaceCss() {
    const face = (family, weight, file) =>
        `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};` +
        `font-display:swap;src:url("${self.registration.scope}vendor/fonts/${file}") format("woff2");}`;
    return [
        face('IBM Plex Sans', 400, 'ibm-plex-sans-latin-400-normal.woff2'),
        face('IBM Plex Sans', 500, 'ibm-plex-sans-latin-500-normal.woff2'),
        face('IBM Plex Sans', 600, 'ibm-plex-sans-latin-600-normal.woff2'),
        face('IBM Plex Sans', 700, 'ibm-plex-sans-latin-700-normal.woff2'),
        face('IBM Plex Mono', 400, 'ibm-plex-mono-latin-400-normal.woff2'),
        face('IBM Plex Mono', 500, 'ibm-plex-mono-latin-500-normal.woff2'),
        face('IBM Plex Mono', 600, 'ibm-plex-mono-latin-600-normal.woff2'),
    ].join('\n');
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        const cache = await caches.open(CACHE_VERSION);
        // Best-effort precache: don't let one missing asset fail the whole SW.
        await Promise.all(SHELL.map((u) =>
            cache.add(u).catch((err) => console.warn('[sw] precache miss', u, err))));
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (e) => {
    e.waitUntil((async () => {
        // Drop stale shell caches from older versions.
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)));
        await self.clients.claim();
    })());
});

// ── OPFS reads (the content provider) ─────────────────────────────────────────

// Walk a slash-path under the OPFS root to { dir, leaf }. Case-insensitive: if an
// exact segment isn't found, retry against a case-folded directory listing — the
// case-insensitive resolution HttpServer does for Dash paths.
async function resolveOpfs(root, path) {
    const parts = path.split('/').filter(Boolean);
    const leaf = parts.pop();
    let dir = root;
    for (const p of parts) dir = await getChildDir(dir, p);
    return { dir, leaf };
}

async function getChildDir(dir, name) {
    try { return await dir.getDirectoryHandle(name); }
    catch { /* fall through to case-insensitive scan */ }
    const want = name.toLowerCase();
    for await (const [n, h] of dir.entries()) {
        if (h.kind === 'directory' && n.toLowerCase() === want) return h;
    }
    throw new Error(`no dir ${name}`);
}

async function getChildFile(dir, name) {
    try { return await dir.getFileHandle(name); }
    catch { /* fall through */ }
    const want = name.toLowerCase();
    for await (const [n, h] of dir.entries()) {
        if (h.kind === 'file' && n.toLowerCase() === want) return h;
    }
    throw new Error(`no file ${name}`);
}

// Read an OPFS file's bytes by path (case-insensitive). Throws on miss.
async function readOpfs(path) {
    const root = await navigator.storage.getDirectory();
    const { dir, leaf } = await resolveOpfs(root, path);
    const fh = await getChildFile(dir, leaf);
    return (await fh.getFile()).arrayBuffer();
}

// ── Docset serving ────────────────────────────────────────────────────────────

// The OPFS manifest (docsets/index.json), cached. seedIndex writes it before any
// documents stream in, so it is available for the id→bundle-path mapping the
// origin fallback needs. Re-read on a miss (a freshly imported docset appends to
// it), though imports write all their docs to OPFS so the fallback rarely fires.
let manifestCache = null;
async function docsetManifest() {
    if (manifestCache) return manifestCache;
    try { manifestCache = JSON.parse(new TextDecoder().decode(await readOpfs('docsets/index.json'))).docsets; }
    catch { manifestCache = []; }
    return manifestCache;
}

// Origin fallback for a document not yet streamed into OPFS: index-first seeding
// makes search live before the Documents/ tree finishes copying (seedDocuments),
// so a page opened in that window may not be in OPFS yet. Map the docset id back
// to its dev-server bundle path via the manifest and fetch the original file.
// Returns an ArrayBuffer, or null if unmappable / not found.
async function fetchOriginDoc(rest) {
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    const id = decodeURIComponent(rest.slice(0, slash));
    const relPath = rest.slice(slash + 1);
    let m = (await docsetManifest()).find((d) => d.id === id);
    if (!m) { manifestCache = null; m = (await docsetManifest()).find((d) => d.id === id); }
    if (!m || !m.path) return null;
    try {
        const res = await fetch(new URL(`${m.path}/${relPath}`, self.registration.scope));
        return res.ok ? await res.arrayBuffer() : null;
    } catch { return null; }
}

// Serve a /zeal-docset/<id>/<relPath> request from OPFS, falling back to the
// origin while the background doc seed catches up. HTML responses get the
// local-font <link> injected so framed pages use vendored IBM Plex.
async function serveDocset(reqPath) {
    // /zeal-docset/<id>/<relPath...>  →  OPFS docsets/<id>/<relPath...>
    const rest = reqPath.slice(DOCSET_PREFIX.length);
    const opfsPath = `docsets/${decodeURIComponent(rest)}`;
    let buf = null;
    try { buf = await readOpfs(opfsPath); }
    catch {
        // One retry: on a first-install load the seed's OPFS writes can momentarily
        // race a read (handle not yet visible). A short retry settles it.
        try { await new Promise((r) => setTimeout(r, 60)); buf = await readOpfs(opfsPath); }
        catch { buf = null; }
    }
    // Not in OPFS yet — serve the original from the origin (dev server) while
    // seedDocuments() streams it in. 404 only if that also misses.
    if (!buf) buf = await fetchOriginDoc(rest);
    if (!buf) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });

    const type = mimeFor(rest);
    // Prepend the local @font-face block to each docset _doc.css so the LOCAL
    // IBM Plex applies (the dropped CDN). Same-origin font URLs here work for the
    // top-level "open raw ↗" tab (a normal SW-controlled client). The reader
    // frame, being a null-origin srcdoc, instead gets data-URI faces inlined by
    // the host (app.js) — it can't fetch these same-origin URLs — but it does
    // inline THIS css verbatim, so leaving the faces here is harmless there.
    // Docset HTML is served byte-for-byte: the page's own <link href=../_doc.css>
    // and theme bootstrap stay intact, which is what app.js's inliner expects.
    if (rest.endsWith('_doc.css')) {
        const css = new TextDecoder().decode(buf);
        return new Response(`${fontFaceCss()}\n${css}`, {
            headers: { 'Content-Type': 'text/css; charset=utf-8' },
        });
    }
    return new Response(buf, { headers: { 'Content-Type': type } });
}

// ── Fetch routing ─────────────────────────────────────────────────────────────

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);
    if (url.origin !== self.location.origin) return; // never touch cross-origin

    // Docset files: always from OPFS (the HttpServer mount).
    if (url.pathname.startsWith(DOCSET_PREFIX)) {
        e.respondWith(serveDocset(url.pathname));
        return;
    }

    // App shell: NETWORK-FIRST on localhost (dev), STALE-WHILE-REVALIDATE in
    // production. Both keep the cache up to date and both fall back to cache when
    // offline; they differ only in which the page sees FIRST.
    //
    //   dev  (network-first): always try the network, return it (and refresh the
    //        cache); use cache only when the network fails. An edit to app.js /
    //        index.html / styles.css shows up on the very next reload — no stale
    //        generation, which is what you want while iterating.
    //   prod (stale-while-revalidate): serve the cached copy immediately (fast,
    //        offline) and refetch in the background to update the cache, so an
    //        edit lands at most one reload later.
    //
    // Why not plain cache-first (the original strategy): it pinned whatever shell
    // was first cached and never refreshed it unless CACHE_VERSION changed (the SW
    // only reinstalls when sw.js's own bytes change). New code never reached the
    // browser — UI edits like the ".zip import" menu item silently "vanished"
    // behind the stale cache.
    //
    // The fetch + cache update is kicked off synchronously (so waitUntil keeps the
    // SW alive to finish it) and overlaps the cache lookup. Skip the raw dev-bundle
    // tree under /docsets/ — that is background-seed traffic whose bytes belong in
    // OPFS (served via /zeal-docset/), so shell-caching it would double-store docs.
    const isSeedTraffic = url.pathname.includes('/docsets/');
    const fetchAndCache = fetch(e.request).then(async (res) => {
        if (e.request.method === 'GET' && res.ok && res.type === 'basic' && !isSeedTraffic) {
            const cache = await caches.open(CACHE_VERSION);
            await cache.put(e.request, res.clone());
        }
        return res;
    }).catch(() => null);   // offline / network error → fall back to cache below
    e.waitUntil(fetchAndCache);
    const offline504 = () => new Response('Offline and not cached', { status: 504, headers: { 'Content-Type': 'text/plain' } });
    e.respondWith((async () => {
        if (IS_DEV) {
            const fresh = await fetchAndCache;                       // network-first
            if (fresh) return fresh;
            return (await caches.match(e.request, { ignoreSearch: true })) || offline504();
        }
        const cached = await caches.match(e.request, { ignoreSearch: true });   // SWR
        if (cached) return cached;                                   // fast path; refreshed in bg
        return (await fetchAndCache) || offline504();               // first visit: no cache yet
    })());
});
