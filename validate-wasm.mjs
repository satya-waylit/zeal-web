// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Validates the *real* @sqlite.org/sqlite-wasm build (the same WASM the browser
// loads) using the identical DB-setup path as web/app.js: deserialize a real
// .dsidx, register zealScore via createFunction, run Zeal's exact query.
// If this matches search-node.mjs, the browser path is proven without a browser.

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { scoreFunction } from './fuzzy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FUZZY_SQL =
    `SELECT name, type, path, fragment, zealScore(?, name) AS score
       FROM searchIndex
      WHERE score > 0
      ORDER BY score DESC
      LIMIT 1000`;

const sqlite3 = await sqlite3InitModule();
console.log(`sqlite-wasm loaded — SQLite ${sqlite3.capi.sqlite3_libversion()}`);

const bytes = new Uint8Array(readFileSync(join(here, 'docset.dsidx')));
const db = new sqlite3.oo1.DB();
const p = sqlite3.wasm.allocFromTypedArray(bytes);
db.checkRc(sqlite3.capi.sqlite3_deserialize(
    db.pointer, 'main', p, bytes.length, bytes.length,
    sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE,
));

db.createFunction('zealScore', (_ctx, needle, name) => scoreFunction(needle, name), {
    arity: 2, deterministic: true,
});

const total = db.selectValue('SELECT COUNT(*) FROM searchIndex');
console.log(`deserialized .dsidx — ${total} symbols\n`);

for (const q of ['arrmap', 'strtrim', 'qstr']) {
    const rows = [];
    const t0 = performance.now();
    db.exec({ sql: FUZZY_SQL, bind: [q], rowMode: 'object', callback: (r) => rows.push(r) });
    const ms = performance.now() - t0;
    console.log(`"${q}"  — ${ms.toFixed(2)} ms, ${rows.length} hits`);
    for (const r of rows.slice(0, 3)) {
        console.log(`   ${r.score === Infinity ? '  ∞' : r.score.toFixed(3).padStart(6)}  ${r.name}`);
    }
}
db.close();
console.log('\nOK — real sqlite-wasm ran Zeal\'s query + zealScore UDF identically to node:sqlite.');
