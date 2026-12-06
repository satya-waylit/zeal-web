// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The pipeline -> app seam, end to end without a browser: build the click
// DevDocs fixture with pipeline run() (fake scraper) into an in-memory store,
// then load that store's catalog.json with the app's catalog.mjs (fetch shim over
// the store), build the dialog rows, download the version (sha256 verified), open
// the docdb, and run the app's fuzzy search over it.
//
// The search goes through web/registry.mjs createRegistry + Registry.search, so it
// runs the app's own FUZZY_SQL (not exported) with zealScore registered; the docdb
// bytes reach it through the registry's resolveUrl seam as a data: URL.
//   node pipeline/test/seam.test.mjs

import assert from 'node:assert/strict';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { run } from '../build.mjs';
import { loadCatalog, catalogRows, downloadVersion } from '../../web/catalog.mjs';
import { openDocDb, DOCDB_FORMAT } from '../../web/docdb.mjs';
import { createRegistry } from '../../web/registry.mjs';
import { scoreFunction } from '../../web/fuzzy.mjs';

const fixture = fileURLToPath(new URL('./fixtures/devdocs/click', import.meta.url));
const BASE = 'https://docs.test/zeal/';

// 1. Pipeline: one doc into an in-memory bucket.
const bucket = new Map();
const store = {
    async getJson(k) { return bucket.has(k) ? JSON.parse(Buffer.from(bucket.get(k)).toString('utf8')) : null; },
    async put(k, bytes) { bucket.set(k, typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes)); },
};
const recipe = { doc: 'click', name: 'Click', devdocs: 'click', series: 'major', keep: 3, eol: null, color: '#336699', icon: 'Py' };
const r = await run({
    store, archiveStore: null, devdocs: '/nonexistent', recipes: [recipe], log: () => {},
    fetchEol: async () => [], now: new Date('2026-12-06T00:00:00Z'),
    runScraper: async () => { const d = await mkdtemp(join(tmpdir(), 'zeal-fake-')); await cp(fixture, d, { recursive: true }); return d; },
});
assert.equal(r.exitCode, 0);
assert.equal(r.results[0].action, 'new');

// A fetch over the bucket, as the public R2 URL would serve it.
const fetchShim = async (url) => {
    const key = String(url).startsWith(BASE) ? String(url).slice(BASE.length) : null;
    const body = key != null ? bucket.get(key) : undefined;
    return body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 });
};

// 2. App: load the catalog, build rows, download + verify.
const catalog = await loadCatalog(`${BASE}catalog.json`, fetchShim);
const rows = catalogRows(catalog, []);
assert.equal(rows.length, 1);
assert.deepEqual({ doc: rows[0].doc, name: rows[0].name, color: rows[0].color, icon: rows[0].icon },
    { doc: 'click', name: 'Click', color: '#336699', icon: 'Py' });
assert.deepEqual(rows[0].chips.map((c) => [c.id, c.state]), [['click@8', 'off']]);
const entry = rows[0].chips[0].entry;
assert.equal(entry.url, `${BASE}docs/click/8/click@8-8.1.7-f${DOCDB_FORMAT}-${entry.sha256.slice(0, 12)}.docdb`);
const bytes = await downloadVersion(entry, fetchShim);
assert.equal(bytes.byteLength, entry.size);
// A tampered copy is refused.
await assert.rejects(downloadVersion({ ...entry, sha256: '0'.repeat(64) }, fetchShim), /sha256 mismatch/);

// 3. Open the docdb.
const sqlite3 = await sqlite3InitModule();
const doc = openDocDb(sqlite3, bytes);
assert.equal(doc.format, DOCDB_FORMAT);
assert.ok(await doc.readFile('api.html'), 'api page is in the docdb');
doc.close();

// 4. Search it the way the app does: registry over the installed manifest entry.
const meta = { id: entry.id, name: rows[0].name, color: rows[0].color, icon: rows[0].icon,
    doc: rows[0].doc, version: entry.version, release: entry.release, sha256: entry.sha256, documents: '', docdb: 1 };
const dataUrl = `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`;
const registry = await createRegistry(sqlite3, scoreFunction, { manifest: [meta], resolveUrl: () => dataUrl });
assert.deepEqual(registry.loadErrors, []);
assert.equal(registry.docsets[0].label, 'Click 8');
const hits = registry.search('clickcmd');
assert.ok(hits.length >= 1, 'fuzzy search returns hits');
assert.equal(hits[0].name, 'click.command');
assert.equal(hits[0].path, 'api.html');
assert.equal(hits[0].fragment, 'click.command');
assert.ok(hits[0].score > 0);
const page = await registry.docsets[0].readFile(hits[0].path);
assert.match(new TextDecoder().decode(page), /id="click.command"/);
for (const ds of registry.docsets) ds.close();

console.log('seam.test.mjs: ok');
