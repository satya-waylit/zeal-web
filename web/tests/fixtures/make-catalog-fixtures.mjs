// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Builds the docs-catalog e2e fixtures from the pipeline's click DevDocs fixture
// (pipeline/test/fixtures/devdocs/click), with the pipeline's own converter
// (devdocsToDocDb). Output, under web/tests/fixtures/catalog/ (gitignored):
//
//   docs/click/<version>/click@<version>-<release>-f1.docdb
//   catalog.json          click 8 (release 8.1.7) + click 7, plus a click 9
//                         entry in a docdb format this app can't read
//   catalog-update.json   the same, but click 8 is a newer release (8.1.8)
//   catalog-update-both.json  click 8 at 8.1.8 and click 7 at 7.1.3: two updates
//   catalog-badsha.json   click 8 points at the 8.1.7 file with a wrong sha256
//   catalog-badcolor.json click with a colour that tries to break out of a
//                         style attribute
//   catalog-badindex.json click 8 is a newer build whose sha256 matches but whose
//                         searchIndex table was dropped (meta + files intact)
//
// guide/advanced is an extra page with no index entry, linked from
// guide/options alongside chart.js (the reader-links race spec needs two).
// Every page carries "Release <release>" so a spec can tell which build it is
// reading, and the 8.1.8 build adds one symbol (click.group) that 8.1.7 lacks.
//
// Version urls are relative to the catalog file, as the pipeline publishes them.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { devdocsToDocDb } from '../../../pipeline/devdocs-to-docdb.mjs';
import { DOCDB_FORMAT, openDocDb } from '../../docdb.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', '..', 'pipeline', 'test', 'fixtures', 'devdocs', 'click');
const out = join(here, 'catalog');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const sqlite3 = await sqlite3InitModule();
const tmp = mkdtempSync(join(tmpdir(), 'zeal-catalog-'));
const ROW = { doc: 'click', name: 'Click', color: '#5b8fc9', icon: 'Py' };

// Convert a copy of the click fixture with its DevDocs release overridden,
// each page stamped with the release, and `extraEntries` added to its index.
async function build(version, release, extraEntries = []) {
    const dir = join(tmp, `${version}-${release}`);
    cpSync(src, dir, { recursive: true });
    const readJson = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...readJson('meta.json'), release }));
    const db = readJson('db.json');
    // A second page with no index entry, linked from guide/options next to
    // chart.js, so a spec can follow two entry-less links back to back.
    db['guide/advanced'] = '<h1>Advanced</h1>';
    db['guide/options'] = db['guide/options'].replace('</p>', ' See <a href="advanced">advanced</a>.</p>');
    for (const k of Object.keys(db)) db[k] += `<p class="fixture-release">Release ${release}</p>`;
    writeFileSync(join(dir, 'db.json'), JSON.stringify(db));
    const index = readJson('index.json');
    index.entries.push(...extraEntries);
    writeFileSync(join(dir, 'index.json'), JSON.stringify(index));
    const { bytes } = await devdocsToDocDb(sqlite3, dir, { doc: ROW.doc, version, color: ROW.color, icon: ROW.icon });
    const id = `${ROW.doc}@${version}`;
    const url = `docs/${ROW.doc}/${version}/${id}-${release}-f${DOCDB_FORMAT}.docdb`;
    mkdirSync(dirname(join(out, url)), { recursive: true });
    writeFileSync(join(out, url), bytes);
    return {
        id, version, release, url, size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        published: '2026-12-01T00:00:00.000Z', docdbFormat: DOCDB_FORMAT,
    };
}

const v8 = await build('8', '8.1.7');
const v8new = await build('8', '8.1.8', [{ name: 'click.group', path: 'api#click.group', type: 'Commands' }]);
const v7 = await build('7', '7.1.2');
const v7new = await build('7', '7.1.3');
const v9future = {
    id: 'click@9', version: '9', release: '9.0.0', url: 'docs/click/9/click@9-9.0.0-f99.docdb',
    size: v8.size, sha256: '0'.repeat(64), published: '2026-12-01T00:00:00.000Z', docdbFormat: DOCDB_FORMAT + 98,
};

// The 8.1.8 build with its searchIndex dropped: a well-formed, checksummed
// docdb the registry can't search.
function withoutIndex(good) {
    const doc = openDocDb(sqlite3, new Uint8Array(readFileSync(join(out, good.url))));
    let bytes;
    try {
        doc.db.exec('DROP TABLE searchIndex');
        bytes = sqlite3.capi.sqlite3_js_db_export(doc.db.pointer);
    } finally { doc.close(); }
    const url = `docs/click/8/click@8-8.1.8-noindex-f${DOCDB_FORMAT}.docdb`;
    writeFileSync(join(out, url), bytes);
    return { ...good, url, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}
const v8noindex = withoutIndex(v8new);

const write = (name, versions, row = ROW) => writeFileSync(join(out, name), JSON.stringify({
    format: 1, generated: '2026-12-01T00:00:00.000Z', docs: [{ ...row, versions }],
}, null, 2));
write('catalog.json', [v9future, v8, v7]);
write('catalog-update.json', [v9future, v8new, v7]);
write('catalog-update-both.json', [v8new, v7new]);
write('catalog-badsha.json', [{ ...v8, sha256: 'f'.repeat(64) }, v7]);
write('catalog-badindex.json', [v8noindex, v7]);
write('catalog-badcolor.json', [v8, v7], { ...ROW, color: 'red" onfocus="window.__pwned=1" x="' });

rmSync(tmp, { recursive: true, force: true });
console.log(`catalog fixtures -> ${out}`);
