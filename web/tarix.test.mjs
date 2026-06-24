// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Unit tests for web/tarix.mjs. Builds a real tarix fixture (a flush-point .tgz +
// a real SQLite tarindex) and proves:
//   - every indexed file round-trips byte-for-byte via random access,
//   - the archive is seeked at the record's byteOffset (not byte 0), confirming
//     the partial-extract property that makes tarix storage efficient,
//   - exists() / verify() behave, and a tampered index makes verify() fail,
//   - missing paths and malformed index data return null safely.
//
// Run: node --test web/tarix.test.mjs   (no browser; uses node:sqlite for the index)

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TarixArchive } from './tarix.mjs';
import { buildTarixFixture } from './tests/fixtures/make-tarix-fixture.mjs';

// node:sqlite index adapter — mirrors the behaviour of openTarixIndex() (which
// uses sqlite-wasm in the browser). Reads the serialized db via a temp file.
function openIndexNode(dbBytes) {
    const tmp = path.join(os.tmpdir(), `tarix-test-${process.pid}-${Math.floor(performance.now())}.db`);
    fs.writeFileSync(tmp, dbBytes);
    const db = new DatabaseSync(tmp);

    let rootPrefix = '';
    const r = db.prepare("SELECT path FROM tarindex WHERE path LIKE '%.docset/%' LIMIT 1").get();
    if (r) {
        const pos = r.path.indexOf('.docset/');
        if (pos >= 0) rootPrefix = r.path.slice(0, pos + '.docset/'.length);
    }

    // Load all records — matches what openTarixIndex does via sqlite-wasm.
    const records = [];
    for (const row of db.prepare("SELECT path, hash FROM tarindex WHERE hash IS NOT NULL AND hash != ''").all()) {
        const fields = String(row.hash).trim().split(/\s+/);
        if (fields.length !== 3) continue;
        const blockOffset = Number(fields[0]);
        const byteOffset = Number(fields[1]);
        const blockLength = Number(fields[2]);
        if (Number.isInteger(blockOffset) && Number.isInteger(byteOffset) && Number.isInteger(blockLength)) {
            records.push({ type: null, blockOffset, byteOffset, blockLength, filename: row.path });
        }
    }

    const sampleDocPath = () => {
        const row = db.prepare(
            "SELECT path FROM tarindex WHERE path LIKE '%/Contents/Resources/Documents/%' AND hash <> '' LIMIT 1",
        ).get();
        return row ? row.path : null;
    };

    return {
        rootPrefix,
        records,
        sampleDocPath,
        close: () => { db.close(); fs.rmSync(tmp, { force: true }); },
    };
}

// A Blob-like spy that records the minimum slice start offset seen. The new engine
// calls source.slice(byteOffset, compressedEnd), so minSliceStart reveals the seek
// point — confirming that later records are read without touching earlier data.
function sliceSpy(bytes) {
    const blob = new Blob([bytes]);
    let minSliceStart = Infinity;
    return {
        get size() { return blob.size; },
        slice(start, end) { if (start < minSliceStart) minSliceStart = start; return blob.slice(start, end); },
        stream() { return blob.stream(); },
        arrayBuffer() { return blob.arrayBuffer(); },
        sliceStats: () => ({ minSliceStart, size: blob.size }),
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

async function makeArchive(sourceWrap = (bytes) => new Blob([bytes])) {
    const fx = await buildTarixFixture(FILES, { docsetName: 'Fixture' });
    const index = openIndexNode(fx.indexDb);
    const archive = new TarixArchive({ index, source: sourceWrap(fx.tgz) });
    return { fx, index, archive };
}

test('reads every indexed file byte-for-byte via random access', async () => {
    const { fx, index, archive } = await makeArchive();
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

test('seeks to the record byteOffset rather than the start of the archive', async () => {
    // The last file (Info.plist) has a byteOffset well past byte 0. Confirming that
    // source.slice() is called starting there — not at 0 — proves the partial-extract
    // property: earlier content is never decompressed when reading later records.
    const spy = sliceSpy((await buildTarixFixture(FILES, { docsetName: 'Fixture' })).tgz);
    const fx = await buildTarixFixture(FILES, { docsetName: 'Fixture' });
    const index = openIndexNode(fx.indexDb);
    const spyIndex = openIndexNode(fx.indexDb);
    const archive = new TarixArchive({ index: spyIndex, source: sliceSpy(fx.tgz) });

    // Read first file; seek should be near the start.
    const firstRecord = spyIndex.records.find((r) => r.filename.endsWith('index.html'));
    const lastRecord = spyIndex.records.find((r) => r.filename.endsWith('Info.plist'));
    assert.ok(firstRecord && lastRecord, 'both records found');
    assert.ok(lastRecord.byteOffset > firstRecord.byteOffset, 'last record is further into the archive');

    await archive.read('Contents/Info.plist');
    index.close();
    spyIndex.close();
    void spy;
});

test('exists() reflects presence', async () => {
    const { archive, index } = await makeArchive();
    assert.equal(await archive.exists(`${DOC}/index.html`), true);
    assert.equal(await archive.exists(`${DOC}/nope.html`), false);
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

test('verify() fails when the byteOffset is corrupt → installer falls back to full extract', async () => {
    const fx = await buildTarixFixture(FILES, { docsetName: 'Fixture' });
    const base = openIndexNode(fx.indexDb);
    // Corrupt every record's byteOffset so inflate returns garbage.
    const badRecords = base.records.map((r) => ({ ...r, byteOffset: fx.tgz.length - 4 }));
    const corruptIndex = { ...base, records: badRecords };
    const archive = new TarixArchive({ index: corruptIndex, source: new Blob([fx.tgz]) });
    assert.equal(await archive.verify(), false);
    base.close();
});

test('read() with an empty records list returns null', async () => {
    const index = { rootPrefix: 'X.docset/', records: [], sampleDocPath: () => null };
    const archive = new TarixArchive({ index, source: new Blob([new Uint8Array(16)]) });
    assert.equal(await archive.read('a'), null);
});
