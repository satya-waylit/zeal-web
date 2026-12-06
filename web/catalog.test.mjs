// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// catalog.mjs: loading catalog.json, turning it into dialog rows (one per doc,
// one chip per version with off/on/update state), and downloading a version
// with its sha256 checked. Plain node assert script.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadCatalog, catalogRows, downloadVersion } from './catalog.mjs';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { DOCDB_FORMAT, buildDocDb, openDocDb } from './docdb.mjs';
import { safeColor, DEFAULT_COLOR, validateDocDb } from './registry.mjs';

let pass = 0;
async function t(name, fn) {
    try { await fn(); pass++; }
    catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const v = (version, release, sha256, extra = {}) => ({
    id: `click@${version}`, version, release, url: `docs/click/${version}/click@${version}-${release}-f1.docdb`,
    size: 1000, sha256, published: '2026-12-01T00:00:00Z', docdbFormat: 1, ...extra,
});
const catalog = {
    format: 1, generated: '2026-12-01T00:00:00Z',
    docs: [{
        doc: 'click', name: 'Click', color: '#336699', icon: 'Py',
        versions: [
            v('9', '9.0.0', 'c'.repeat(64), { docdbFormat: DOCDB_FORMAT + 1 }),
            v('8', '8.1.8', 'b'.repeat(64)),
            v('7', '7.1.2', 'a'.repeat(64)),
        ],
    }, {
        doc: 'future', name: 'Future', color: '#000', icon: 'F',
        versions: [v('1', '1.0', 'd'.repeat(64), { id: 'future@1', docdbFormat: DOCDB_FORMAT + 1 })],
    }],
};

await t('catalogRows: absent -> off, same sha -> on, older sha -> update', () => {
    const installed = [
        { id: 'click@7', doc: 'click', version: '7', release: '7.1.2', sha256: 'a'.repeat(64) },
        { id: 'click@8', doc: 'click', version: '8', release: '8.1.7', sha256: 'e'.repeat(64) },
        { id: 'bash', name: 'Bash' },
    ];
    const rows = catalogRows(catalog, installed);
    assert.equal(rows.length, 1, 'a doc with no readable version is left out');
    const [row] = rows;
    assert.deepEqual([row.doc, row.name, row.color, row.icon], ['click', 'Click', '#336699', 'Py']);
    assert.deepEqual(row.chips.map((c) => [c.id, c.version, c.state, c.size]),
        [['click@8', '8', 'update', 1000], ['click@7', '7', 'on', 1000]]);
    assert.equal(row.chips[0].entry.release, '8.1.8', 'chip carries its catalog entry');
});

await t('catalogRows: nothing installed -> every readable chip off', () => {
    const [row] = catalogRows(catalog, []);
    assert.deepEqual(row.chips.map((c) => c.state), ['off', 'off']);
});

await t('catalogRows: versions newer than DOCDB_FORMAT are not offered', () => {
    const [row] = catalogRows(catalog, []);
    assert.ok(!row.chips.some((c) => c.id === 'click@9'));
});

await t('loadCatalog: parses and resolves version urls against the catalog url', async () => {
    const fetchImpl = async (url) => {
        assert.equal(url, 'https://r2.example/catalog.json');
        return new Response(JSON.stringify(catalog), { status: 200 });
    };
    const c = await loadCatalog('https://r2.example/catalog.json', fetchImpl);
    assert.equal(c.docs[0].versions[1].url, 'https://r2.example/docs/click/8/click@8-8.1.8-f1.docdb');
    assert.equal(catalog.docs[0].versions[1].url.startsWith('docs/'), true, 'input not mutated');
});

await t('loadCatalog: throws on non-OK, bad JSON, wrong shape and an empty url', async () => {
    await assert.rejects(loadCatalog('https://r2.example/c.json', async () => new Response('nope', { status: 404 })));
    await assert.rejects(loadCatalog('https://r2.example/c.json', async () => new Response('{not json', { status: 200 })));
    await assert.rejects(loadCatalog('https://r2.example/c.json', async () => new Response('{"format":1}', { status: 200 })));
    await assert.rejects(loadCatalog('', async () => { throw new Error('must not fetch'); }));
});

const body = new TextEncoder().encode('docdb bytes');
const served = async () => new Response(body, { status: 200 });

await t('downloadVersion: returns the bytes when sha256 matches', async () => {
    const out = await downloadVersion({ url: 'https://r2.example/x.docdb', sha256: sha(body) }, served);
    assert.ok(out instanceof Uint8Array);
    assert.deepEqual([...out], [...body]);
});

await t('downloadVersion: rejects a sha256 mismatch', async () => {
    await assert.rejects(downloadVersion({ url: 'https://r2.example/x.docdb', sha256: '0'.repeat(64) }, served), /sha256/);
});

await t('downloadVersion: rejects a non-OK response', async () => {
    await assert.rejects(downloadVersion({ url: 'https://r2.example/x.docdb', sha256: sha(body) },
        async () => new Response('', { status: 500 })));
});

await t('safeColor: keeps plain hex, replaces anything that could leave a style attribute', () => {
    assert.equal(safeColor('#336699'), '#336699');
    assert.equal(safeColor('#abc'), '#abc');
    for (const bad of ['red" onfocus="x', 'red', 'url(x)', '#12345g', '', null, undefined, '#336699;color:red']) {
        assert.equal(safeColor(bad), DEFAULT_COLOR, String(bad));
    }
});

const sqlite3 = await sqlite3InitModule();
const good = await buildDocDb(sqlite3, {
    meta: { id: 'v@1', name: 'V' },
    entries: [{ name: 'thing', type: 'Function', path: 'a.html', fragment: null }],
    files: [{ path: 'a.html', data: new TextEncoder().encode('<p>a</p>') }],
});
// Re-export a copy of `good` after running `sql` on it.
function mutate(sql) {
    const d = openDocDb(sqlite3, good);
    try { d.db.exec(sql); return sqlite3.capi.sqlite3_js_db_export(d.db.pointer); } finally { d.close(); }
}

await t('validateDocDb: a good docdb passes', () => { validateDocDb(sqlite3, good); });

await t('validateDocDb: rejects a dropped or reshaped searchIndex, and a newer format', () => {
    assert.throws(() => validateDocDb(sqlite3, mutate('DROP TABLE searchIndex')));
    assert.throws(() => validateDocDb(sqlite3, mutate(
        'DROP TABLE searchIndex; CREATE TABLE searchIndex(id INTEGER PRIMARY KEY, name TEXT)')));
    assert.throws(() => validateDocDb(sqlite3, mutate(`UPDATE meta SET value='${DOCDB_FORMAT + 1}' WHERE key='format'`)), /newer/);
});

console.log(`catalog.test — ${pass} passed${process.exitCode ? ', FAILURES above' : ''}`);
