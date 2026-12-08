// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Builds web/tests/fixtures/Fixture.docset.zip — a tiny but REAL Dash-format
// .docset (Info.plist + a dash-schema docSet.dsidx + a Documents/ page) packed
// into a .zip the app's own import.mjs::parseZip can read. The import spec drops
// this onto #docsetZip and asserts the whole FS-import → docdb → OPFS → live
// search path works. We zip with STORED entries (compression method 0) so no
// deflate dependency is needed; parseZip supports both stored and deflate.
//
//   node web/tests/fixtures/make-fixture-docset.mjs

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'Fixture.docset.zip');
const BUNDLE = 'Fixture.docset';

// ── 1. Build the dash-schema .dsidx (a plain SQLite file) ──────────────────────
// A distinctive symbol name (zealFixtureWidget) the shipped docsets never carry,
// so the import spec can prove the NEW docset's rows entered search. `symbol`
// lets the feed fixture below use its own distinct marker (zealFeedWidget).
function buildDsidx(symbol = 'zealFixtureWidget', extraRows = []) {
    const tmp = mkdtempSync(join(tmpdir(), 'zeal-fixture-'));
    const path = join(tmp, 'docSet.dsidx');
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE searchIndex(
        id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);`);
    const rows = [
        [symbol, 'Class', 'fixture.html'],
        [`${symbol}.render`, 'Method', 'fixture.html'],
        [`${symbol}Constant`, 'Constant', 'fixture.html'],
        ...extraRows,
    ];
    const ins = db.prepare('INSERT INTO searchIndex(name, type, path, fragment) VALUES (?,?,?,?)');
    db.exec('BEGIN');
    for (const [name, type, p, frag = null] of rows) ins.run(name, type, p, frag);
    db.exec('COMMIT');
    db.exec('CREATE INDEX idx_name ON searchIndex (name COLLATE NOCASE);');
    db.close();
    // node:sqlite has no in-memory export, so read the temp file back.
    const bytes = readFileSync(path);
    rmSync(tmp, { recursive: true, force: true });
    return bytes;
}

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key><string>zeal-fixture</string>
    <key>CFBundleName</key><string>Fixture Docs</string>
    <key>DocSetPlatformFamily</key><string>fixture</string>
    <key>DashDocSetFamily</key><string>dash</string>
    <key>isDashDocset</key><true/>
</dict>
</plist>
`;

const DOC_CSS = `body{font-family:system-ui,sans-serif;margin:24px;color:#222}
h1{font-size:20px} code{font-family:monospace}`;

const FIXTURE_HTML = `<!doctype html>
<html data-theme="light">
<head><meta charset="utf-8"><link rel="stylesheet" href="../_doc.css"></head>
<body>
  <h1>zealFixtureWidget</h1>
  <p>An imported fixture symbol. If you can read this in the reader pane, the
     FS-import → docdb → OPFS → reader path all work.</p>
  <p><a id="to-part-a" href="second.html#part-a">Part A of the second page</a></p>
  <script>
    // Minimal theme bridge (matches the host<->frame contract in app.js).
    addEventListener('message', (e) => {
      if (e.data && e.data.source === 'zeal' && e.data.kind === 'theme')
        document.documentElement.dataset.theme = e.data.theme;
    });
    parent.postMessage({ source: 'zeal-frame', kind: 'ready' }, '*');
  </script>
</body>
</html>
`;

// A second page holding TWO indexed entries, told apart only by their fragment
// (the shape real docsets use: many symbols per page). fixture.html links to the
// FIRST one by `second.html#part-a`, so following that link must open that
// entry — not whichever row happens to share the path.
const SECOND_HTML = `<!doctype html>
<html data-theme="light">
<head><meta charset="utf-8"><link rel="stylesheet" href="_doc.css"></head>
<body>
  <h2 id="part-a">zealFixturePartA</h2>
  <p>The first anchored entry on the second page.</p>
  <div style="height:2000px"></div>
  <h2 id="part-b">zealFixturePartB</h2>
  <p>The second anchored entry on the second page.</p>
</body>
</html>
`;

// Extra index rows for the import fixture: the two anchored entries above, and
// one whose page the bundle does NOT ship (the reader's missing-page path).
const FIXTURE_EXTRA_ROWS = [
    ['zealFixturePartA', 'Section', 'second.html', 'part-a'],
    ['zealFixturePartB', 'Section', 'second.html', 'part-b'],
    ['zealFixtureMissing', 'Class', 'missing.html'],
];

// ── 2. A minimal ZIP writer (stored entries, correct CRC32) ────────────────────
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
    const enc = new TextEncoder();
    const locals = [];
    const central = [];
    let offset = 0;
    for (const { name, data } of files) {
        const nameBytes = enc.encode(name);
        const crc = crc32(data);
        const size = data.length;

        const local = Buffer.alloc(30 + nameBytes.length);
        local.writeUInt32LE(0x04034b50, 0);    // local file header sig
        local.writeUInt16LE(20, 4);            // version needed
        local.writeUInt16LE(0, 6);             // flags
        local.writeUInt16LE(0, 8);             // method 0 = stored
        local.writeUInt16LE(0, 10);            // mod time
        local.writeUInt16LE(0, 12);            // mod date
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(size, 18);         // compressed size
        local.writeUInt32LE(size, 22);         // uncompressed size
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(0, 28);            // extra len
        Buffer.from(nameBytes).copy(local, 30);
        locals.push(local, Buffer.from(data));

        const cd = Buffer.alloc(46 + nameBytes.length);
        cd.writeUInt32LE(0x02014b50, 0);       // central dir header sig
        cd.writeUInt16LE(20, 4);               // version made by
        cd.writeUInt16LE(20, 6);               // version needed
        cd.writeUInt16LE(0, 8);                // flags
        cd.writeUInt16LE(0, 10);               // method
        cd.writeUInt16LE(0, 12);               // mod time
        cd.writeUInt16LE(0, 14);               // mod date
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(size, 20);
        cd.writeUInt32LE(size, 24);
        cd.writeUInt16LE(nameBytes.length, 28);
        cd.writeUInt16LE(0, 30);               // extra
        cd.writeUInt16LE(0, 32);               // comment
        cd.writeUInt16LE(0, 34);               // disk number
        cd.writeUInt16LE(0, 36);               // internal attrs
        cd.writeUInt32LE(0, 38);               // external attrs
        cd.writeUInt32LE(offset, 42);          // local header offset
        Buffer.from(nameBytes).copy(cd, 46);
        central.push(cd);

        offset += local.length + size;
    }
    const cdBuf = Buffer.concat(central);
    const cdOffset = offset;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

// ── 3. Assemble + write ────────────────────────────────────────────────────────
const enc = new TextEncoder();
const dsidx = buildDsidx('zealFixtureWidget', FIXTURE_EXTRA_ROWS);
const files = [
    { name: `${BUNDLE}/Contents/Info.plist`, data: enc.encode(INFO_PLIST) },
    { name: `${BUNDLE}/Contents/Resources/docSet.dsidx`, data: dsidx },
    { name: `${BUNDLE}/Contents/Resources/Documents/_doc.css`, data: enc.encode(DOC_CSS) },
    { name: `${BUNDLE}/Contents/Resources/Documents/fixture.html`, data: enc.encode(FIXTURE_HTML) },
    { name: `${BUNDLE}/Contents/Resources/Documents/second.html`, data: enc.encode(SECOND_HTML) },
];

rmSync(OUT, { force: true });
writeFileSync(OUT, zip(files));
console.log(`Wrote ${OUT} (${files.length} entries, dsidx ${dsidx.length} bytes)`);

