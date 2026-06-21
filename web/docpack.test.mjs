// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Correctness oracle for docpack.mjs (the SQLite blob store). Builds a pack from
// a synthetic Documents/ tree, then asserts every file round-trips byte-for-byte,
// case-insensitive lookup works, misses return null, and re-import (INSERT OR
// REPLACE) overwrites. Uses the real @sqlite.org/sqlite-wasm build — the same
// engine the browser loads — exactly as validate-wasm.mjs does, so the browser
// path is proven without a browser.
//
//   node docpack.test.mjs

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { buildPack, openPack, readFromPack, isPackable, PACK_RELPATH } from './docpack.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } };
const bytesEqual = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);

const enc = (s) => new TextEncoder().encode(s);

const sqlite3 = await sqlite3InitModule();
console.log(`docpack.test — SQLite ${sqlite3.capi.sqlite3_libversion()}`);

// ── A synthetic bundle: nested dirs, mixed case, an asset, a binary blob, empty ──
const entries = [
    { relPath: 'Contents/Resources/Documents/builtins/echo.html', data: enc('<h1>echo</h1>') },
    { relPath: 'Contents/Resources/Documents/builtins/Printf.html', data: enc('<h1>printf</h1>') },
    { relPath: 'Contents/Resources/Documents/std/string.html', data: enc('<p>string ☃ unicode</p>') },
    { relPath: 'Contents/Resources/Documents/_doc.css', data: enc('body{color:#222}') },
    { relPath: 'Contents/Resources/Documents/img/logo.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]) },
    { relPath: 'Contents/Resources/Documents/empty.html', data: new Uint8Array(0) },
    // These two are NOT packable — they must be filtered out by the import layer,
    // but buildPack itself stores whatever it's given, so we pass only packables.
];

// isPackable contract.
ok(isPackable('Contents/Resources/Documents/x.html'), 'doc html is packable');
ok(!isPackable('Contents/Resources/docSet.dsidx'), '.dsidx is NOT packable');
ok(!isPackable('Contents/meta.json'), 'meta.json is NOT packable');
ok(!isPackable(PACK_RELPATH), 'the pack itself is NOT packable');

// ── Build ──
const packBytes = buildPack(sqlite3, entries);
ok(packBytes instanceof Uint8Array && packBytes.length > 0, 'buildPack returns non-empty bytes');
// A SQLite file starts with "SQLite format 3\0".
ok(new TextDecoder().decode(packBytes.subarray(0, 15)) === 'SQLite format 3', 'pack is a real SQLite file');

// ── Read back via a kept-open handle ──
const pack = openPack(sqlite3, packBytes);
for (const e of entries) {
    ok(bytesEqual(pack.read(e.relPath), e.data), `round-trip ${e.relPath}`);
}

// Empty file round-trips as a zero-length (non-null) blob.
ok(bytesEqual(pack.read('Contents/Resources/Documents/empty.html'), new Uint8Array(0)), 'empty file → empty blob');

// Case-insensitive fallback (Dash paths vary in case).
ok(bytesEqual(pack.read('contents/resources/documents/builtins/ECHO.html'),
    enc('<h1>echo</h1>')), 'case-insensitive lookup hits');

// Leading slash is tolerated.
ok(bytesEqual(pack.read('/Contents/Resources/Documents/std/string.html'),
    enc('<p>string ☃ unicode</p>')), 'leading slash tolerated');

// Misses return null.
ok(pack.read('Contents/Resources/Documents/nope.html') === null, 'missing file → null');
ok(pack.has('Contents/Resources/Documents/builtins/echo.html'), 'has() true for present file');
ok(!pack.has('Contents/Resources/Documents/ghost.html'), 'has() false for absent file');
pack.close();

// ── One-shot reader ──
ok(bytesEqual(readFromPack(sqlite3, packBytes, 'Contents/Resources/Documents/_doc.css'),
    enc('body{color:#222}')), 'readFromPack one-shot works');

// ── Re-import overwrites (INSERT OR REPLACE) ──
const updated = buildPack(sqlite3, [
    { relPath: 'Contents/Resources/Documents/builtins/echo.html', data: enc('<h1>echo v2</h1>') },
    { relPath: 'Contents/Resources/Documents/builtins/echo.html', data: enc('<h1>echo v3</h1>') },
]);
ok(bytesEqual(readFromPack(sqlite3, updated, 'Contents/Resources/Documents/builtins/echo.html'),
    enc('<h1>echo v3</h1>')), 'duplicate path → last write wins');

// ── Size sanity: the pack is in the ballpark of the payload, not absurdly larger ──
const payload = entries.reduce((n, e) => n + e.data.length, 0);
console.log(`  payload ${payload} B → pack ${packBytes.length} B`);
ok(packBytes.length < payload + 64 * 1024, 'pack overhead is bounded (small fixture)');

console.log(`\n${fail === 0 ? '✓ PASS' : '✗ FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
