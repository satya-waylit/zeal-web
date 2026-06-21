// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// docpack — a single-file SQLite "blob store" for a docset's Documents/ tree.
//
// The problem it solves (the import-is-slow report): a real .docset is THOUSANDS
// of tiny HTML files. The old import path (opfs.importDocset → writeFiles) created
// each one as its own OPFS file — a `getFileHandle({create})` + `createWritable()`
// + `write` + `close()` per file, and every `close()` flushes. Even at
// concurrency 8 that is thousands of create+flush round-trips, which dominates the
// import. Serving paid a matching cost: the SW walked the OPFS directory tree per
// request (sw.js resolveOpfs/getChildDir).
//
// The fix is to stop exploding the bundle into many files. We pack the whole
// Documents/ tree (plus assets like _doc.css / icons) into ONE SQLite database —
// a `files(path → body)` table — and write that single file to OPFS. Import is
// then one big write; a doc read is an indexed `SELECT … WHERE path = ?`. This is
// SQLite's own "35% Faster Than the Filesystem" scenario (many small blobs in one
// file), and it reuses the sqlite-wasm engine the app already loads + the
// deserialize-into-memory pattern the registry already uses for the .dsidx.
//
// What stays OUTSIDE the pack (kept as standalone OPFS files):
//   - Contents/Resources/docSet.dsidx — the registry fetches + deserializes it on
//     its own (registry.openDocset); leaving it standalone keeps that path
//     unchanged, and it is a single file anyway (no small-file cost).
//   - Contents/meta.json — read as a plain file.
// Everything else is packable() and goes into the pack.
//
// This module is ENGINE-AGNOSTIC: every entry point takes the initialized
// `sqlite3` module, so it runs unchanged on the vendored browser build and on the
// `@sqlite.org/sqlite-wasm` node build (which is how docpack.test.mjs proves it).

// Where the pack lives inside a bundle (and thus under OPFS docsets/<id>/…).
export const PACK_RELPATH = 'Contents/Resources/docs.sqlite';

// The blob-store schema. A rowid table with a TEXT PRIMARY KEY: `path` gets its
// own unique index for O(log n) lookups while the (potentially large) `body`
// stays in the rowid btree — the layout SQLite recommends for blob stores (a
// WITHOUT ROWID table would inline big blobs into the key btree). `body` is
// nullable so a zero-length bundle file can't trip a NOT NULL constraint.
const SCHEMA_SQL = 'CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, body BLOB)';

// Should this bundle-relative file go INTO the pack? Everything except the two
// files the rest of the system reads directly as standalone OPFS files.
export function isPackable(relPath) {
    const r = String(relPath).replace(/^\/+/, '').toLowerCase();
    if (!r) return false;
    if (r === PACK_RELPATH.toLowerCase()) return false;          // the pack itself
    if (r === 'contents/resources/docset.dsidx') return false;   // registry reads it
    if (r === 'contents/meta.json') return false;                // read as a plain file
    return true;
}

// Build a pack from { relPath, data } entries and return the serialized SQLite
// database bytes (a Uint8Array) ready to write to OPFS as ONE file. All inserts
// run in a single transaction — the whole point is to amortize what used to be
// thousands of independent filesystem writes into one DB build + one byte dump.
export function buildPack(sqlite3, entries) {
    const db = new sqlite3.oo1.DB();   // in-memory
    try {
        db.exec('PRAGMA page_size=4096');
        db.exec('PRAGMA journal_mode=OFF');   // throwaway build DB — no rollback journal
        db.exec(SCHEMA_SQL);
        db.exec('BEGIN');
        const stmt = db.prepare('INSERT OR REPLACE INTO files(path, body) VALUES(?1, ?2)');
        try {
            for (const { relPath, data } of entries) {
                const path = String(relPath).replace(/^\/+/, '');
                const body = data instanceof Uint8Array ? data : new Uint8Array(data);
                // Bind a zero-length blob explicitly as NULL-free X''; oo1 binds an
                // empty Uint8Array as an empty blob, which is what we want.
                stmt.bind(1, path).bind(2, body).stepReset();
            }
        } finally { stmt.finalize(); }
        db.exec('COMMIT');
        // Serialize the in-memory DB to a Uint8Array (the one artifact we persist).
        return sqlite3.capi.sqlite3_js_db_export(db.pointer);
    } finally {
        db.close();
    }
}

// Open a pack (its serialized bytes) for reading. Deserializes into an in-memory
// DB — the SAME approach registry.openDocset uses for the .dsidx, so there is no
// OPFS VFS / worker topology to manage. Returns a small handle:
//   .read(relPath) -> Uint8Array | null   (exact, then case-insensitive)
//   .has(relPath)  -> boolean
//   .close()
// Keep the handle around (one per docset) so the deserialize + statement-prepare
// cost is paid once, not per page view.
export function openPack(sqlite3, bytes) {
    const db = new sqlite3.oo1.DB();
    const p = sqlite3.wasm.allocFromTypedArray(bytes);
    db.checkRc(sqlite3.capi.sqlite3_deserialize(
        db.pointer, 'main', p, bytes.length, bytes.length,
        sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE));

    // Two prepared statements, reused per read. Dash docset paths vary in case
    // (the same case-insensitive resolution HttpServer / sw.js getChildFile do),
    // so we try an exact match first, then fall back to COLLATE NOCASE.
    const exact = db.prepare('SELECT body FROM files WHERE path = ?1');
    const nocase = db.prepare('SELECT body FROM files WHERE path = ?1 COLLATE NOCASE LIMIT 1');

    const readWith = (stmt, key) => {
        let out = null;
        try {
            stmt.bind(1, key);
            if (stmt.step()) {
                const b = stmt.get(0);
                // Copy out of the engine's buffer so it stays valid after reset().
                out = b == null ? null : (b instanceof Uint8Array ? b.slice() : b);
            }
        } finally { stmt.reset(); }
        return out;
    };

    return {
        read(relPath) {
            const key = String(relPath).replace(/^\/+/, '');
            const hit = readWith(exact, key);
            return hit != null ? hit : readWith(nocase, key);
        },
        has(relPath) { return this.read(relPath) != null; },
        close() { exact.finalize(); nocase.finalize(); db.close(); },
    };
}

// One-shot read (open, read, close). Convenient for callers that don't keep a
// pack open; prefer openPack(...).read(...) when reading many files from one pack.
export function readFromPack(sqlite3, bytes, relPath) {
    const pack = openPack(sqlite3, bytes);
    try { return pack.read(relPath); } finally { pack.close(); }
}
