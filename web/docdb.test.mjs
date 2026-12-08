// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Round-trip oracle for docdb.mjs (single-file docset format).
//   node web/docdb.test.mjs

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { DOCDB_FORMAT, buildDocDb, openDocDb, gzip, gunzip } from './docdb.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } };
const bytesEqual = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);
const enc = (s) => new TextEncoder().encode(s);

const sqlite3 = await sqlite3InitModule();
console.log(`docdb.test — SQLite ${sqlite3.capi.sqlite3_libversion()}`);

const big = enc('<p>repeat me</p>'.repeat(700)); // ~11 KB, repetitive
const small = enc('<h1>hi ☃</h1>');
const bytes = await buildDocDb(sqlite3, {
    meta: { id: 'bash', name: 'Bash', version: '5.2' },
    entries: [
        { name: 'echo', type: 'Command', path: 'builtins/echo.html', fragment: null },
        { name: 'printf', type: 'Command', path: 'builtins/Printf.html', fragment: 'top' },
    ],
    files: [
        { path: 'builtins/echo.html', data: small },
        { path: 'builtins/Printf.html', data: big },
    ],
});
ok(bytes instanceof Uint8Array && bytes.length > 0, 'build returns bytes');

const d = openDocDb(sqlite3, bytes);
try {
    ok(d.meta.name === 'Bash', 'meta.name');
    ok(d.meta.id === 'bash', 'meta.id');
    ok(d.format === DOCDB_FORMAT && d.format === 1, 'format === 1');
    ok(d.db.selectValue('SELECT count(*) FROM searchIndex') === 2, 'searchIndex has 2 rows');
    ok(bytesEqual(await d.readFile('builtins/echo.html'), small), 'readFile round-trips');
    ok(bytesEqual(await d.readFile('builtins/printf.html'), big), 'case-insensitive hit');
    ok(bytesEqual(await d.readFile('/builtins/echo.html'), small), 'leading slash tolerated');
    ok((await d.readFile('nope.html')) === null, 'missing -> null');
    const stored = d.db.selectValue("SELECT length(body) FROM files WHERE path='builtins/Printf.html'");
    ok(stored < big.length, `stored body is gzipped (${stored} < ${big.length})`);
} finally { d.close(); }

ok(bytesEqual(await gunzip(await gzip(small)), small), 'gzip/gunzip round-trip');

// Not a docdb: valid SQLite but no meta.format row.
const raw = new sqlite3.oo1.DB();
raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)');
const plain = sqlite3.capi.sqlite3_js_db_export(raw.pointer);
raw.close();
let threw = null;
try { openDocDb(sqlite3, plain).close(); } catch (e) { threw = e; }
ok(threw && /not a docdb/.test(threw.message), 'no meta.format throws /not a docdb/');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
