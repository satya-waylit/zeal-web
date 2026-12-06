// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Unit tests for the PWA feed-download path (feeds.mjs, SPEC §9.2). Runs under
// node (no browser): feed parsing is regex-based, gunzip uses the platform
// DecompressionStream (present in node ≥18), and the tar is built in-test. The
// extraction output is fed through the REAL import pipeline (import.mjs
// collectFromFiles) to prove a downloaded archive installs exactly like an
// FS-imported folder — the whole point of routing both through one path.

import { gzipSync } from 'node:zlib';
import {
    parseDashXmlFeed, parseJsonFeed, parseFeed, normalizeFeedUrl,
    pickArchiveUrl, applyProxy, untarGz, parseTar, downloadDocsetFiles,
} from './feeds.mjs';
import { collectFromFiles } from './import.mjs';

let pass = 0, fail = 0;
const enc = new TextEncoder();
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } }
function eq(a, b, msg) { ok(a === b, `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`); }

// ── A tiny ustar tar builder (so the test owns its fixture) ────────────────────
function tarHeader(name, size, type = '0') {
    const h = new Uint8Array(512);
    const put = (str, off, len) => { const b = enc.encode(str); h.set(b.subarray(0, len), off); };
    put(name, 0, 100);
    put('0000644', 100, 8); put('0000000', 108, 8); put('0000000', 116, 8);
    put(size.toString(8).padStart(11, '0'), 124, 12);
    put('00000000000', 136, 12);
    put('        ', 148, 8);                        // checksum field = spaces while summing
    h[156] = type.charCodeAt(0);
    put('ustar\0', 257, 6); put('00', 263, 2);
    let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    return h;
}
function buildTar(files) {
    const blocks = [];
    for (const { name, data } of files) {
        const bytes = typeof data === 'string' ? enc.encode(data) : data;
        blocks.push(tarHeader(name, bytes.length));
        const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
        padded.set(bytes);
        blocks.push(padded);
    }
    blocks.push(new Uint8Array(1024));             // two zero blocks = end of archive
    const total = blocks.reduce((n, b) => n + b.length, 0);
    const out = new Uint8Array(total);
    let off = 0; for (const b of blocks) { out.set(b, off); off += b.length; }
    return out;
}

console.log('\nfeeds.mjs — feed parsing + .tgz extraction');

// ── Feed parsing ───────────────────────────────────────────────────────────────
const xml = `<entry>
  <name>Python 3</name>
  <version>3.12.0</version>
  <url>https://sanfrancisco.kapeli.com/feeds/Python_3.tgz</url>
  <url>https://newyork.kapeli.com/feeds/Python_3.tgz</url>
</entry>`;
const x = parseDashXmlFeed('https://kapeli.com/feeds/Python_3.xml', xml);
eq(x.name, 'Python 3', 'xml feed name');
eq(x.version, '3.12.0', 'xml feed latest version');
eq(x.urls.length, 2, 'xml feed url count');
eq(pickArchiveUrl(x), 'https://sanfrancisco.kapeli.com/feeds/Python_3.tgz', 'pickArchiveUrl = first mirror');

const xmlNoName = parseDashXmlFeed('https://example.com/feeds/Go.xml', '<entry><url>https://x/Go.tgz</url></entry>');
eq(xmlNoName.name, 'Go', 'xml feed name defaults to file name minus .xml');

const j = parseJsonFeed('https://x/feed.json', { name: 'Redis', title: 'Redis', versions: ['7.2'], urls: ['https://x/Redis.tgz'], revision: '3', tarix: true });
eq(j.name, 'Redis', 'json feed name');
eq(j.version, '7.2', 'json feed version');
eq(j.revision, 3, 'json revision parsed to int');
ok(j.tarix === true, 'json tarix flag');

eq(parseFeed('x', '{"name":"A","urls":["u"]}').name, 'A', 'parseFeed sniffs JSON by body');
eq(parseFeed('x.xml', '<name>B</name>').name, 'B', 'parseFeed falls back to XML');

let threw = false; try { parseJsonFeed('x', { urls: [] }); } catch { threw = true; }
ok(threw, 'feed with no name throws');

// normalizeFeedUrl
eq(normalizeFeedUrl('https://kapeli.com/feeds/Go.xml'), 'https://kapeli.com/feeds/Go.xml', 'normalize passes https through');
eq(normalizeFeedUrl('dash-feed://https%3A%2F%2Fkapeli.com%2Ffeeds%2FGo.xml'), 'https://kapeli.com/feeds/Go.xml', 'normalize unwraps dash-feed://');
let badProto = false; try { normalizeFeedUrl('ftp://x/y'); } catch { badProto = true; }
ok(badProto, 'normalize rejects non-http(s)');

// applyProxy
eq(applyProxy('https://x/y', ''), 'https://x/y', 'no proxy → unchanged');
eq(applyProxy('https://x/y?a=b', 'https://p/?u={url}'), 'https://p/?u=https%3A%2F%2Fx%2Fy%3Fa%3Db', 'proxy {url} template');
eq(applyProxy('https://x/y', 'https://p/'), 'https://p/https%3A%2F%2Fx%2Fy', 'proxy prefix append');

// ── tar parsing (ustar prefix + GNU long name) ─────────────────────────────────
const longRel = 'Contents/Resources/Documents/' + 'a/'.repeat(60) + 'deep.html';   // > 100 chars
{
    // GNU long-name entry ('L') carrying the path, followed by the file entry.
    const longBlocks = [];
    longBlocks.push(tarHeader('././@LongLink', longRel.length, 'L'));
    const nameBytes = enc.encode(longRel);
    const namePadded = new Uint8Array(Math.ceil(nameBytes.length / 512) * 512);
    namePadded.set(nameBytes); longBlocks.push(namePadded);
    longBlocks.push(tarHeader('Foo.docset/truncated-name', 5, '0'));
    const dataPadded = new Uint8Array(512); dataPadded.set(enc.encode('hello'));
    longBlocks.push(dataPadded);
    longBlocks.push(new Uint8Array(1024));
    let n = 0; for (const b of longBlocks) n += b.length;
    const tarBytes = new Uint8Array(n); let o = 0; for (const b of longBlocks) { tarBytes.set(b, o); o += b.length; }
    const parsed = parseTar(tarBytes);
    eq(parsed.length, 1, 'GNU long-name tar yields one file');
    eq(parsed[0].path, longRel, 'GNU long name applied to following entry');
}

// ── End-to-end: build a .docset .tgz, extract, install through import.mjs ───────
const bundle = [
    { name: 'Demo.docset/Contents/Info.plist', data:
        '<?xml version="1.0"?><plist version="1.0"><dict>' +
        '<key>CFBundleName</key><string>Demo</string>' +
        '<key>CFBundleIdentifier</key><string>demo</string></dict></plist>' },
    { name: 'Demo.docset/Contents/Resources/docSet.dsidx', data: 'SQLite format 3\0(not a real index; root marker)' },
    { name: 'Demo.docset/Contents/Resources/Documents/index.html', data: '<h1>Demo</h1>' },
];
const tgz = gzipSync(Buffer.from(buildTar(bundle)));
const files = await untarGz(new Uint8Array(tgz));
eq(files.length, 3, 'untarGz returns all bundle files');
ok(files.some((f) => /docSet\.dsidx$/.test(f.path)), 'extracted list contains the dsidx');

const collected = await collectFromFiles(files);
eq(collected.meta.name, 'Demo', 'collectFromFiles derives name from Info.plist');
eq(collected.meta.id, 'demo', 'collectFromFiles derives id from CFBundleIdentifier');
ok(collected.entries.some((e) => e.relPath === 'Contents/Resources/Documents/index.html'),
    'entries are bundle-relative (root stripped) for OPFS layout');

// ── downloadDocsetFiles with a stub fetch (feed + archive) ─────────────────────
const stubFetch = async (url) => {
    if (url.endsWith('.xml')) {
        return { ok: true, headers: { get: () => 'application/xml' },
            text: async () => '<name>Demo</name><version>1</version><url>https://x/Demo.tgz</url>' };
    }
    // archive: return the gzip bytes; no body stream → arrayBuffer path
    return { ok: true, headers: { get: () => String(tgz.length) },
        arrayBuffer: async () => tgz.buffer.slice(tgz.byteOffset, tgz.byteOffset + tgz.byteLength) };
};
const phases = [];
const dl = await downloadDocsetFiles('https://kapeli.com/feeds/Demo.xml',
    { fetchImpl: stubFetch, onProgress: (p) => phases.push(p.phase) });
eq(dl.feedMeta.name, 'Demo', 'downloadDocsetFiles parses the feed');
eq(dl.files.length, 3, 'downloadDocsetFiles extracts the archive');
ok(phases.includes('feed') && phases.includes('download') && phases.includes('extract'),
    'progress reports feed → download → extract');

// A feed advertising tarix is still extracted fully (the tarix index is never
// fetched): files present, no tarix payload.
const tarixUrls = [];
const tarixFetch = async (url) => {
    tarixUrls.push(url);
    if (url.endsWith('.json')) {
        return { ok: true, headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({ name: 'TX', versions: ['1'], urls: ['https://x/TX.tgz'], tarix: true }) };
    }
    return { ok: true, headers: { get: () => String(tgz.length) },
        arrayBuffer: async () => tgz.buffer.slice(tgz.byteOffset, tgz.byteOffset + tgz.byteLength) };
};
const tx = await downloadDocsetFiles('https://x/feed.json', { fetchImpl: tarixFetch });
ok(!tx.tarix && Array.isArray(tx.files) && tx.files.length === 3, 'tarix feed → full extract (files present)');
ok(!tarixUrls.some((u) => u.endsWith('.tarix')), 'tarix feed → the .tarix index is never fetched');

console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
