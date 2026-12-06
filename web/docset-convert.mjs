// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Convert a Dash/ZDash `.docset` bundle (as returned by import.mjs
// `collectFromFiles`) into a single-file docdb (see docdb.mjs).

import { buildDocDb } from './docdb.mjs';
import { stripDashEntry } from './registry.mjs';

// ZDash docsets keep entries in Apple Core Data tables. This view rebuilds the
// four searchIndex columns by joining along the Core Data foreign keys:
//   ztoken.ZMETAINFORMATION -> ztokenmetainformation.Z_PK
//   ztokenmetainformation.ZFILE -> zfilepath.Z_PK
//   ztoken.ZTOKENTYPE -> ztokentype.Z_PK
const ZDASH_VIEW_SQL =
    `CREATE VIEW IF NOT EXISTS searchIndex AS
       SELECT ztokenname AS name, ztypename AS type, zpath AS path, zanchor AS fragment
       FROM ztoken
       INNER JOIN ztokenmetainformation ON ztoken.zmetainformation = ztokenmetainformation.z_pk
       INNER JOIN zfilepath ON ztokenmetainformation.zfile = zfilepath.z_pk
       INNER JOIN ztokentype ON ztoken.ztokentype = ztokentype.z_pk`;

// A WAL-mode .dsidx makes an in-memory deserialize look for a `-wal` file and
// fail with CANTOPEN. Distributed docsets are fully checkpointed, so resetting
// the two version bytes (offsets 18-19, SQLite file format §1.3) to rollback
// mode is safe. Non-SQLite input is left untouched.
const SQLITE_MAGIC = 'SQLite format 3\0';
function normalizeWalHeader(bytes) {
    if (bytes.length < 20) return;
    for (let i = 0; i < SQLITE_MAGIC.length; i++) {
        if (bytes[i] !== SQLITE_MAGIC.charCodeAt(i)) return;
    }
    if (bytes[18] === 2 && bytes[19] === 2) { bytes[18] = 1; bytes[19] = 1; }
}

function readSymbols(sqlite3, idxBytes) {
    const bytes = new Uint8Array(idxBytes); // copy: header fix + wasm ownership
    normalizeWalHeader(bytes);
    const db = new sqlite3.oo1.DB();
    try {
        const p = sqlite3.wasm.allocFromTypedArray(bytes);
        db.checkRc(sqlite3.capi.sqlite3_deserialize(
            db.pointer, 'main', p, bytes.length, bytes.length,
            sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE));
        const has = db.selectValue(
            `SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name='searchIndex' COLLATE NOCASE`);
        let hasFragment = false;
        if (!has) {
            db.exec(ZDASH_VIEW_SQL);
            hasFragment = true;
        } else {
            db.exec({ sql: 'PRAGMA table_info(searchIndex)', rowMode: 'object',
                callback: (r) => { if (String(r.name).toLowerCase() === 'fragment') hasFragment = true; } });
        }
        const sql = hasFragment
            ? 'SELECT name, type, path, fragment FROM searchIndex'
            : 'SELECT name, type, path, NULL AS fragment FROM searchIndex';
        const out = [];
        db.exec({ sql, rowMode: 'object', callback: (r) => out.push({
            name: r.name, type: r.type,
            path: stripDashEntry(r.path ?? ''),
            fragment: r.fragment == null ? null : stripDashEntry(r.fragment),
        }) });
        return out;
    } finally { db.close(); }
}

export async function docsetToDocDb(sqlite3, { meta, entries }) {
    const idxPath = String(meta.index || '').toLowerCase();
    const idx = entries.find((e) => e.relPath.toLowerCase() === idxPath);
    if (!idx) throw new Error(`docset index not found: ${meta.index}`);

    const docs = String(meta.documents || '').replace(/\/+$/, '');
    const prefix = docs ? docs + '/' : '';
    const files = [];
    for (const e of entries) {
        if (e.relPath.startsWith(prefix)) files.push({ path: e.relPath.slice(prefix.length), data: e.data });
    }

    const out = { source: 'import' };
    for (const k of ['id', 'name', 'color', 'icon']) if (meta[k] != null) out[k] = String(meta[k]);
    return buildDocDb(sqlite3, { meta: out, entries: readSymbols(sqlite3, idx.data), files });
}
