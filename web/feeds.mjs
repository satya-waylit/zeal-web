// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Feed download — the second acquisition path (SPEC §9.2), the PWA half of what
// electron/feeds.js does in the desktop shell. Zeal downloads a docset *feed*
// (an XML or JSON manifest with a name, version, and a list of `.tgz` mirror
// URLs), fetches one archive, and extracts it into the bundle layout. This module
// does the same in the browser, then hands the extracted files to the SAME import
// pipeline FS-import uses (import.mjs `collectFromFiles`): bundle-root detection,
// meta derivation, OPFS pack write, live registry add — all reused unchanged.
//
// ── The CORS reality (SPEC §9.2) ──────────────────────────────────────────────
// Docset feeds + archives live on servers (kapeli.com and mirrors) that do NOT
// send permissive CORS headers, so a browser fetch() is blocked. Two ways out,
// both supported here via the `proxy` option:
//   - PWA: route requests through a CORS proxy the user configures (settings;
//     default off). `applyProxy` rewrites the URL through it.
//   - Electron: the main process has no CORS constraint — there `proxy` is '' and
//     fetch hits the origin directly (electron/feeds.js is the native analogue).
// The parsing + extraction below are origin-agnostic; only the fetch is proxied.
//
// Feed-format fields mirror zeal/src/libs/registry/docsetmetadata.cpp and the
// extraction/strip contract mirrors zeal/src/libs/core/extractor.cpp — the same
// references electron/feeds.js cites, kept in sync so both shells agree.

// ── Feed parsing (regex, no DOMParser → also runs under node for tests) ────────

function decodeXmlEntities(s) {
    return s
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

// Parse a Dash XML feed (the common dash-feed:// case). Mirrors
// DocsetMetadata::fromDashFeed (docsetmetadata.cpp:184-230): a flat list of
// <name>, <version>, <url> elements, extracted tolerantly.
export function parseDashXmlFeed(feedUrl, xml) {
    const text = String(xml);
    const pickAll = (tag) => {
        const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
        const out = []; let m;
        while ((m = re.exec(text)) !== null) out.push(decodeXmlEntities(m[1].trim()));
        return out;
    };
    let name = pickAll('name')[0];
    if (!name) {                                   // default to the feed file name
        let base = feedUrl;
        try { base = new URL(feedUrl).pathname; } catch { /* keep raw */ }
        name = base.split('/').pop() || 'docset';
        if (name.toLowerCase().endsWith('.xml')) name = name.slice(0, -4);
    }
    return normalizeMetadata({
        name, title: name.replace(/_/g, ' '),
        versions: pickAll('version'), urls: pickAll('url'),
        feed_url: feedUrl, tarix: false,
    });
}

// Parse a JSON feed. Mirrors DocsetMetadata(const QJsonObject&)
// (docsetmetadata.cpp:17-58).
export function parseJsonFeed(feedUrl, json) {
    const o = typeof json === 'string' ? JSON.parse(json) : json;
    return normalizeMetadata({
        name: o.name,
        title: o.title || o.name,
        aliases: Array.isArray(o.aliases) ? o.aliases : [],
        versions: Array.isArray(o.versions) ? o.versions : [],
        revision: o.revision != null ? (parseInt(o.revision, 10) || 0) : 0,
        size: o.size != null ? Number(o.size) : 0,
        tarix: Boolean(o.tarix),
        feed_url: o.feed_url || feedUrl,
        urls: Array.isArray(o.urls) ? o.urls : [],
        extra: o.extra || {},
    });
}

function normalizeMetadata(m) {
    const name = (m.name || '').trim();
    if (!name) throw new Error('Invalid docset feed: missing <name>.');
    const versions = m.versions || [];
    return {
        name, title: m.title || name, aliases: m.aliases || [],
        versions, version: versions.length ? versions[0] : '',
        revision: m.revision || 0, size: m.size || 0, tarix: Boolean(m.tarix),
        feed_url: m.feed_url || '', urls: (m.urls || []).filter(Boolean),
        extra: m.extra || {},
    };
}

// Detect feed type from content-type / URL / body shape and parse accordingly.
export function parseFeed(feedUrl, body, contentType) {
    const looksJson =
        (contentType && /json/i.test(contentType)) ||
        /\.json(\?|$)/i.test(feedUrl) ||
        /^\s*[{[]/.test(String(body));
    return looksJson ? parseJsonFeed(feedUrl, body) : parseDashXmlFeed(feedUrl, body);
}

// Normalize a feed URL/name (handle dash-feed://, enforce http(s)). Mirrors the
// dash-feed:// unwrap in docsetsdialog.cpp:155-158.
export function normalizeFeedUrl(feedUrlOrName) {
    let s = String(feedUrlOrName || '').trim();
    if (!s) throw new Error('Empty feed URL.');
    if (s.startsWith('dash-feed://')) s = decodeURIComponent(s.slice('dash-feed://'.length));
    const u = new URL(s);                          // throws on malformed input
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error(`Unsupported feed protocol: ${u.protocol}`);
    }
    return u.toString();
}

// Pick an archive URL from the feed's mirror list (Qt picks at random across
// mirrors, docsetmetadata.cpp:174-177; the deterministic first is fine for v1).
export function pickArchiveUrl(metadata) {
    const urls = metadata.urls || [];
    if (!urls.length) throw new Error(`Feed for "${metadata.name}" lists no archive URLs.`);
    return urls[0];
}

// ── Network (with the optional CORS proxy) ─────────────────────────────────────

// Rewrite a URL through a CORS proxy. The proxy string is either a template
// containing "{url}" (replaced with the encoded URL) or a prefix the encoded URL
// is appended to. Empty proxy → the URL unchanged (Electron / CORS-enabled host).
export function applyProxy(url, proxy) {
    if (!proxy) return url;
    return proxy.includes('{url}')
        ? proxy.replace('{url}', encodeURIComponent(url))
        : proxy + encodeURIComponent(url);
}

async function httpGet(url, proxy, fetchImpl) {
    const res = await fetchImpl(applyProxy(url, proxy), { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res;
}

// Fetch + parse a feed.
export async function fetchFeed(feedUrl, { proxy = '', fetchImpl = fetch } = {}) {
    const res = await httpGet(feedUrl, proxy, fetchImpl);
    const ct = res.headers?.get?.('content-type') || '';
    return parseFeed(feedUrl, await res.text(), ct);
}

// Download an archive to memory, streaming byte progress. Returns a Uint8Array.
export async function downloadArchive(url, { proxy = '', fetchImpl = fetch, onProgress } = {}) {
    const res = await httpGet(url, proxy, fetchImpl);
    const total = Number(res.headers?.get?.('content-length') || 0);
    // Streaming path (progress); fall back to a single arrayBuffer read if the
    // response isn't a readable stream (some proxies / test doubles).
    if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = new Uint8Array(await res.arrayBuffer());
        onProgress?.({ phase: 'download', received: buf.byteLength, total: total || buf.byteLength });
        return buf;
    }
    const reader = res.body.getReader();
    const chunks = []; let received = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); received += value.byteLength;
        onProgress?.({ phase: 'download', received, total });
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
}

// ── Extraction: .tgz → the normalized { path, getBytes } file list ─────────────
//
// gunzip with the platform DecompressionStream (same approach import.mjs uses for
// zip deflate), then parse the tar. The output shape is IDENTICAL to import.mjs's
// pickers, so collectFromFiles consumes it unchanged — feed-downloaded and
// folder-imported docsets travel the exact same install path.

// Inflate a gzip stream (.tgz) via the platform DecompressionStream.
export async function gunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Read a NUL-terminated field as UTF-8 (tar names can be UTF-8).
function tarField(u8, off, len) {
    let end = off; const max = off + len;
    while (end < max && u8[end] !== 0) end++;
    return new TextDecoder().decode(u8.subarray(off, end));
}
function tarOctal(u8, off, len) {
    const s = tarField(u8, off, len).trim();
    return s ? parseInt(s, 8) || 0 : 0;
}

// Parse a (decompressed) tar into the normalized file list. Handles ustar (with
// the 155-byte `prefix` for long paths), GNU long names ('L'), and pax extended
// headers ('x' `path=`); the strip of the single leading archive directory is NOT
// done here — collectFromFiles locates the bundle root by finding
// Contents/Resources/docSet.dsidx at any depth, so `Foo.docset/Contents/...`
// resolves the same way a picked folder does. Directories / symlinks are skipped.
export function parseTar(u8) {
    const out = [];
    let p = 0;
    let nextName = null;                            // pending GNU/pax long name
    while (p + 512 <= u8.length) {
        // A run of zero bytes (≥1 zero block) marks end-of-archive.
        let zero = true;
        for (let i = 0; i < 512; i++) { if (u8[p + i] !== 0) { zero = false; break; } }
        if (zero) break;

        let name = tarField(u8, p, 100);
        const size = tarOctal(u8, p + 124, 12);
        const type = String.fromCharCode(u8[p + 156]);
        const ustar = tarField(u8, p + 257, 6).startsWith('ustar');
        const prefix = ustar ? tarField(u8, p + 345, 155) : '';
        if (prefix) name = `${prefix}/${name}`;

        const dataStart = p + 512;
        const dataEnd = dataStart + size;

        if (type === 'L') {                          // GNU long name → next entry
            nextName = tarField(u8, dataStart, size).replace(/\0+$/, '');
        } else if (type === 'x' || type === 'g') {   // pax extended header
            const rec = new TextDecoder().decode(u8.subarray(dataStart, dataEnd));
            const m = rec.match(/\d+ path=([^\n]*)\n/);
            if (m) nextName = m[1];
        } else if (type === '0' || type === '\0' || type === '') {  // regular file
            const finalName = nextName || name;
            nextName = null;
            const s = dataStart, e = dataEnd;
            out.push({ path: finalName, getBytes: async () => u8.slice(s, e) });
        } else {                                      // dir (5), symlink, etc.
            nextName = null;
        }
        // Advance past the data, padded up to the next 512-byte boundary.
        p = dataEnd + ((512 - (size % 512)) % 512);
    }
    return out;
}

// .tgz bytes → normalized { path, getBytes } file list (gunzip + untar).
export async function untarGz(bytes) {
    return parseTar(await gunzip(bytes));
}

// ── tarix partial-extract (extractor.cpp installTarixDocset) ───────────────────
// A tarix docset keeps its compressed .tgz and serves documents from it on demand
// (web/tarix.mjs) instead of unpacking the whole Documents/ tree. The companion
// index lives at the archive URL + ".tarix" (docsetsdialog.cpp:417-419).

export function deriveTarixIndexUrl(archiveUrl) {
    const u = new URL(archiveUrl);
    u.pathname = u.pathname + '.tarix';
    return u.toString();
}

const SQLITE_MAGIC = 'SQLite format 3\0';

// The downloaded .tarix is gzip-compressed; inside is the SQLite tarindex db,
// sometimes wrapped in a single-entry tar. Mirrors Extractor::extractTarixIndex
// (extractor.cpp:209-260, which uses libarchive's raw/tar auto-detection) plus the
// gzip-signature soft-404 guard (docsetsdialog.cpp:438). Returns the db bytes.
export async function extractTarixIndex(downloadBytes) {
    if (downloadBytes.length < 2 || downloadBytes[0] !== 0x1f || downloadBytes[1] !== 0x8b) {
        throw new Error('not gzip-compressed (mirror soft-404?)');
    }
    const inner = await gunzip(downloadBytes);
    const head = new TextDecoder('latin1').decode(inner.subarray(0, SQLITE_MAGIC.length));
    if (head === SQLITE_MAGIC) return inner;        // plain gzip of the db
    const files = parseTar(inner);                  // else: a single-entry tar
    if (files.length) return files[0].getBytes();
    throw new Error('tarix index archive is empty');
}

// ── Orchestration ─────────────────────────────────────────────────────────────
// Full PWA flow: feed → metadata → archive → extract → file list. Returns the
// extracted { files } (for collectFromFiles) plus the parsed { feedMeta } so the
// caller can stamp version / feed_url / title onto the imported docset's meta
// (enabling later one-click update). The OPFS write + live registry add are the
// caller's job (app.js), exactly as for FS-import.
export async function downloadDocsetFiles(feedUrlOrName, opts = {}) {
    const { proxy = '', onProgress = () => {}, fetchImpl = fetch } = opts;
    const feedUrl = normalizeFeedUrl(feedUrlOrName);

    onProgress({ phase: 'feed', feedUrl });
    const feedMeta = await fetchFeed(feedUrl, { proxy, fetchImpl });

    const archiveUrl = pickArchiveUrl(feedMeta);
    onProgress({ phase: 'download', received: 0, total: feedMeta.size || 0 });
    const tgz = await downloadArchive(archiveUrl, { proxy, fetchImpl, onProgress });

    // tarix partial-extract: when the feed declares tarix and its index downloads,
    // return the retained archive + index so the caller stores the compressed bundle
    // and serves documents on demand (web/tarix.mjs) — no Documents/ explosion. The
    // index VERIFY (which needs sqlite) happens in the caller; any problem here or
    // there falls back to a full extract, exactly as extractor.cpp:66-71 does.
    if (feedMeta.tarix) {
        try {
            const indexUrl = deriveTarixIndexUrl(archiveUrl);
            onProgress({ phase: 'tarix-index', url: indexUrl });
            const download = await downloadArchive(indexUrl, { proxy, fetchImpl });
            const indexBytes = await extractTarixIndex(download);
            onProgress({ phase: 'extracted', tarix: true });
            return { feedMeta, tarix: { archiveBytes: tgz, indexBytes } };
        } catch (e) {
            onProgress({ phase: 'note', message: `tarix index unavailable (${e.message}); full extract.` });
        }
    }

    onProgress({ phase: 'extract' });
    const files = await untarGz(tgz);
    onProgress({ phase: 'extracted', files: files.length });
    return { files, feedMeta };
}
