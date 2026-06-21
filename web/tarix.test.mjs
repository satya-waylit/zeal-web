// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Unit tests for the tarix partial-extract engine (web/tarix.mjs, port of
// zeal/src/libs/util/tarixarchive.cpp). Builds a REAL tarix fixture (a flush-point
// .tgz + a real SQLite tarindex) and proves:
//   - every indexed file round-trips byte-for-byte via random access,
//   - a mid/late record is read WITHOUT decompressing the whole archive
//     (the whole point of tarix),
//   - exists() / verify() behave, and a tampered index makes verify() fail (the
//     installer's "fall back to full extract" signal, extractor.cpp:60-71).
//
// Run: node web/tarix.test.mjs   (no browser; uses node:sqlite for the index, the
// same SQL openTarixIndex() runs against sqlite-wasm in the browser.)

import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TarixArchive } from './tarix.mjs';
import { buildTarixFixture } from './tests/fixtures/make-tarix-fixture.mjs';

// node:sqlite index adapter — mirrors the SQL in openTarixIndex() (which uses
// sqlite-wasm in the browser). Reads the serialized db via a temp file.
function openIndexNode(dbBytes) {
    const tmp = path.join(os.tmpdir(), `tarix-test-${process.pid}-${Math.floor(performance.now())}.db`);
    fs.writeFileSync(tmp, dbBytes);
    const db = new DatabaseSync(tmp);
    let rootPrefix = '';
    const r = db.prepare("SELECT path FROM tarindex WHERE path LIKE '%.docset/%' LIMIT 1").get();
    if (r) { const pos = r.path.indexOf('.docset/'); if (pos >= 0) rootPrefix = r.path.slice(0, pos + '.docset/'.length); }
    const lookupStmt = db.prepare('SELECT hash FROM tarindex WHERE path = ?');
    const sampleStmt = db.prepare("SELECT path FROM tarindex WHERE path LIKE '%/Contents/Resources/Documents/%' AND hash <> '' LIMIT 1");
    return {
        rootPrefix,
        lookup: (p) => { const row = lookupStmt.get(p); return row ? row.hash : null; },
        sampleDocPath: () => { const row = sampleStmt.get(); return row ? row.path : null; },
        close: () => { db.close(); fs.rmSync(tmp, { force: true }); },
    };
}

// A spread of files: tiny, multi-block, and one >100-char path (GNU long name).
const DOC = 'Contents/Resources/Documents';
const longName = `${DOC}/api/deeply/nested/section/with-a-really-quite-long-file-name-to-exceed-one-hundred-bytes.html`;
const FILES = [
    { path: `${DOC}/index.html`, data: '<!doctype html><title>Home</title><h1>Welcome</h1>' },
    { path: `${DOC}/guide.html`, data: '<!doctype html><title>Guide</title>' + 'x'.repeat(5000) },
    { path: `${DOC}/_static/style.css`, data: 'body{color:#222}\n'.repeat(400) },
    { path: longName, data: '<!doctype html><title>Deep</title><p>deep page</p>' },
    { path: 'Contents/Info.plist', data: '<?xml version="1.0"?><plist><dict></dict></plist>' },
];

async function makeArchive() {
    const fx = await buildTarixFixture(FILES, { docsetName: 'Fixture' });
    const index = openIndexNode(fx.indexDb);
    let bytesRead = 0;
    const getRange = async (offset, length) => {
        const end = Math.min(offset + length, fx.tgz.length);
        bytesRead += Math.max(0, end - offset);
        return fx.tgz.subarray(offset, end);
    };
    const archive = new TarixArchive({ index, getRange });
    return { fx, index, archive, stats: () => ({ bytesRead, total: fx.tgz.length }) };
}

test('reads every indexed file byte-for-byte via random access', async () => {
    const { fx, archive, index } = await makeArchive();
    for (const f of FILES) {
        const got = await archive.read(f.path);
        assert.ok(got, `read ${f.path} returned data`);
        const want = typeof f.data === 'string' ? new TextEncoder().encode(f.data) : f.data;
        assert.deepEqual(got, want, `byte-exact: ${f.path}`);
    }
    index.close();
    void fx;
});

test('rootPrefix is derived from the archive root dir', async () => {
    const { index } = await makeArchive();
    assert.equal(index.rootPrefix, 'Fixture.docset/');
    index.close();
});

test('a late record is read without inflating the whole archive', async () => {
    const { archive, stats, index } = await makeArchive();
    // The 5000-byte guide is the 2nd record but the long-CSS (record 3) is biggest;
    // read the LAST doc and confirm we touched far fewer bytes than the full .tgz.
    const got = await archive.read('Contents/Info.plist');
    assert.ok(got);
    const { bytesRead, total } = stats();
    assert.ok(bytesRead < total, `partial read: ${bytesRead} < ${total}`);
    index.close();
});

test('exists() reflects presence', async () => {
    const { archive, index } = await makeArchive();
    assert.equal(archive.exists(`${DOC}/index.html`), true);
    assert.equal(archive.exists(`${DOC}/nope.html`), false);
    index.close();
});

test('read() of an absent path returns null', async () => {
    const { archive, index } = await makeArchive();
    assert.equal(await archive.read(`${DOC}/missing.html`), null);
    index.close();
});

test('verify() passes on a matching index', async () => {
    const { archive, index } = await makeArchive();
    assert.equal(await archive.verify(), true);
    index.close();
});

test('verify() fails on a tampered index → installer falls back to full extract', async () => {
    const fx = await buildTarixFixture(FILES, { docsetName: 'Fixture' });
    // Corrupt the offset of the sample doc so the inflated bytes are garbage.
    const index = openIndexNode(fx.indexDb);
    const real = index.lookup;
    index.lookup = (p) => {
        const h = real(p);
        if (!h) return h;
        const [block, , len] = h.split(/\s+/);
        return `${block} ${fx.tgz.length - 4} ${len}`; // bogus offset near EOF
    };
    const getRange = async (o, l) => fx.tgz.subarray(o, Math.min(o + l, fx.tgz.length));
    const archive = new TarixArchive({ index, getRange });
    assert.equal(await archive.verify(), false);
    index.close();
});

test('malformed hash triples are rejected', async () => {
    const index = {
        rootPrefix: 'X.docset/',
        lookup: () => 'not three fields',
        sampleDocPath: () => null,
    };
    const archive = new TarixArchive({ index, getRange: async () => new Uint8Array() });
    assert.equal(await archive.read('a'), null);

    const index2 = { rootPrefix: '', lookup: () => '0 -1 5', sampleDocPath: () => null };
    const a2 = new TarixArchive({ index: index2, getRange: async () => new Uint8Array() });
    assert.equal(await a2.read('a'), null); // negative offset rejected
});
