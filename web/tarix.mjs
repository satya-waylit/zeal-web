// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Tarix partial-extract reader — adapts the Zeal/Dash SQLite tarindex format for
// the indexed-tar engine (web/vendor/indexed-tar.mjs). Zeal docsets store the index
// in a SQLite `tarindex` table (path, hash) where hash = "<blockOffset> <byteOffset>
// <blockLength>"; the archive is a standard .tgz with zlib FULL FLUSH boundaries at
// each record. This module converts both into the forms indexed-tar expects and
// exposes the same API the rest of the app uses.
//
// See TARIX_FORMAT_SPEC.md in the indexed-tar package for the byte-level format.

import { TarixArchive as CoreTarixArchive } from './vendor/indexed-tar.mjs';

// ── TarixArchive ───────────────────────────────────────────────────────────────
// Wraps the indexed-tar engine with the Zeal SQLite-index API.
//
//   index:  { rootPrefix, records, sampleDocPath }  — from openTarixIndex()
//   source: Blob | File  — the archive (.tgz); must support .slice()/.stream()/.size
//
// Paths passed to exists()/read() are archive-root-relative (e.g.
// "Contents/Resources/Documents/index.html"); rootPrefix is prepended internally.
export class TarixArchive {
    // Zeal .tgz archives are standard gzip without the TARIX COMPRESSED header
    // comment; compressed:'raw' tells indexed-tar to use the byte-offset seek
    // path without validating the gzip comment (added upstream for this case).
    #archivePromise;
    #rootPrefix;
    #sampleDocPath;

    constructor({ index, source }) {
        this.#rootPrefix = index.rootPrefix || '';
        this.#sampleDocPath = index.sampleDocPath || null;
        this.#archivePromise = CoreTarixArchive.open(
            source,
            { version: 1, generator: 'sqlite', records: index.records },
            { compressed: 'raw' },
        );
    }

    get rootPrefix() { return this.#rootPrefix; }

    async exists(path) {
        return Boolean((await this.#archivePromise).find(this.#rootPrefix + path));
    }

    // Read one archive-root-relative file. Returns a Uint8Array, or null if the
    // path is absent or the record is unreadable.
    async read(path) {
        const archive = await this.#archivePromise;
        const record = archive.find(this.#rootPrefix + path);
        if (!record) return null;
        try {
            const entry = await archive.readEntry(record);
            return entry.data;
        } catch {
            return null;
        }
    }

    // Read back one indexed document to confirm the index matches the archive.
    // Returns false → installer falls back to a full extract.
    async verify() {
        const samplePath = this.#sampleDocPath ? this.#sampleDocPath() : null;
        if (!samplePath) return false;
        const archive = await this.#archivePromise;
        const record = archive.find(samplePath);
        if (!record) return false;
        try {
            const entry = await archive.readEntry(record);
            return entry != null && entry.data.byteLength > 0;
        } catch {
            return false;
        }
    }
}

// ── browser glue: open the tarindex from sqlite-wasm ───────────────────────────
// Deserializes a tarixIndex.db into an in-memory sqlite-wasm DB and builds the
// index adapter the TarixArchive engine expects: { rootPrefix, records,
// sampleDocPath, close }.
export function openTarixIndex(sqlite3, dbBytes) {
    const db = new sqlite3.oo1.DB();
    const ptr = sqlite3.wasm.allocFromTypedArray(dbBytes);
    db.checkRc(sqlite3.capi.sqlite3_deserialize(
        db.pointer, 'main', ptr, dbBytes.byteLength, dbBytes.byteLength,
        sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE));

    let rootPrefix = '';
    db.exec({
        sql: "SELECT path FROM tarindex WHERE path LIKE '%.docset/%' LIMIT 1",
        rowMode: 'array',
        callback: (r) => {
            const marker = '.docset/';
            const pos = String(r[0]).indexOf(marker);
            if (pos >= 0) rootPrefix = String(r[0]).slice(0, pos + marker.length);
        },
    });

    const records = [];
    db.exec({
        sql: "SELECT path, hash FROM tarindex WHERE hash IS NOT NULL AND hash != ''",
        rowMode: 'array',
        callback: ([path, hash]) => {
            const fields = String(hash).trim().split(/\s+/);
            if (fields.length !== 3) return;
            const blockOffset = Number(fields[0]);
            const byteOffset = Number(fields[1]);
            const blockLength = Number(fields[2]);
            if (Number.isInteger(blockOffset) && Number.isInteger(byteOffset) && Number.isInteger(blockLength)) {
                records.push({ type: null, blockOffset, byteOffset, blockLength, filename: path });
            }
        },
    });

    const sampleDocPath = () => {
        let path = null;
        db.exec({
            sql: "SELECT path FROM tarindex WHERE path LIKE '%/Contents/Resources/Documents/%' AND hash <> '' LIMIT 1",
            rowMode: 'array',
            callback: (r) => { path = r[0]; },
        });
        return path;
    };

    return { rootPrefix, records, sampleDocPath, close: () => db.close() };
}

// Convenience: open a TarixArchive from a sqlite-wasm handle, the index bytes, and
// a Blob/File archive. Returns { archive, close }.
export function openTarixArchive(sqlite3, indexBytes, archiveFile) {
    const index = openTarixIndex(sqlite3, indexBytes);
    const archive = new TarixArchive({ index, source: archiveFile });
    return { archive, close: index.close };
}
