// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// docdb — the single-file docset format: ONE SQLite database holding
//   meta(key, value)        flat string metadata, incl. `format`
//   searchIndex(...)        the Dash-shaped symbol index
//   files(path, body)       every doc file, gzipped
// Engine-agnostic: every entry point takes the initialized `sqlite3` module.

export const DOCDB_FORMAT = 1;

const SCHEMA_SQL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE searchIndex(id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);
CREATE TABLE files(path TEXT PRIMARY KEY, body BLOB);`;

async function pipe(bytes, stream) {
    const out = new Blob([bytes]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(out).arrayBuffer());
}
export const gzip = (bytes) => pipe(bytes, new CompressionStream('gzip'));
export const gunzip = (bytes) => pipe(bytes, new DecompressionStream('gzip'));

const normPath = (p) => String(p).replace(/^\/+/, '');

export async function buildDocDb(sqlite3, { meta, entries, files }) {
    if (!meta || !meta.id || !meta.name) throw new Error('docdb meta requires id and name');
    // Compress up front: the DB build itself is synchronous.
    const packed = [];
    for (const f of files) {
        const data = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
        packed.push([normPath(f.path), await gzip(data)]);
    }
    const db = new sqlite3.oo1.DB();
    try {
        db.exec('PRAGMA page_size=4096');
        db.exec('PRAGMA journal_mode=OFF');
        db.exec(SCHEMA_SQL);
        db.exec('BEGIN');
        const all = { ...meta, format: String(DOCDB_FORMAT) };
        const m = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?1, ?2)');
        try { for (const [k, v] of Object.entries(all)) if (v != null) m.bind(1, k).bind(2, String(v)).stepReset(); }
        finally { m.finalize(); }
        const s = db.prepare('INSERT INTO searchIndex(name, type, path, fragment) VALUES(?1, ?2, ?3, ?4)');
        try { for (const e of entries) s.bind(1, e.name).bind(2, e.type).bind(3, e.path).bind(4, e.fragment ?? null).stepReset(); }
        finally { s.finalize(); }
        const f = db.prepare('INSERT OR REPLACE INTO files(path, body) VALUES(?1, ?2)');
        try { for (const [p, b] of packed) f.bind(1, p).bind(2, b).stepReset(); }
        finally { f.finalize(); }
        db.exec('COMMIT');
        return sqlite3.capi.sqlite3_js_db_export(db.pointer);
    } finally { db.close(); }
}

export function openDocDb(sqlite3, bytes) {
    const db = new sqlite3.oo1.DB();
    try {
        const p = sqlite3.wasm.allocFromTypedArray(bytes);
        db.checkRc(sqlite3.capi.sqlite3_deserialize(
            db.pointer, 'main', p, bytes.length, bytes.length,
            sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE));
        const meta = {};
        let hasMeta = false;
        try {
            db.exec({ sql: 'SELECT key, value FROM meta', rowMode: 'array',
                callback: (r) => { meta[r[0]] = r[1]; hasMeta = true; } });
        } catch { hasMeta = false; }
        if (!hasMeta || meta.format == null) throw new Error('not a docdb: missing meta.format');
        const format = Number(meta.format);

        const exact = db.prepare('SELECT body FROM files WHERE path = ?1');
        const nocase = db.prepare('SELECT body FROM files WHERE path = ?1 COLLATE NOCASE LIMIT 1');
        const readWith = (stmt, key) => {
            let out = null;
            try {
                stmt.bind(1, key);
                if (stmt.step()) { const b = stmt.get(0); out = b == null ? null : b.slice(); }
            } finally { stmt.reset(); }
            return out;
        };
        return {
            db, meta, format,
            async readFile(path) {
                const key = normPath(path);
                const hit = readWith(exact, key) ?? readWith(nocase, key);
                return hit == null ? null : gunzip(hit);
            },
            close() { exact.finalize(); nocase.finalize(); db.close(); },
        };
    } catch (e) { db.close(); throw e; }
}
