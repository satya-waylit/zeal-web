// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Tarix partial-extract reader — the web port of zeal/src/libs/util/tarixarchive.cpp
// (SPEC §9.2 "tarix partial extract"). Reads individual files out of a docset's
// retained .tgz WITHOUT unpacking it, so a tarix docset costs only its compressed
// size on disk (OPFS) instead of the full extracted tree.
//
// ── How tarix works (tarixarchive.h:18-23) ────────────────────────────────────
// The archive is a regular .tgz, but built with a zlib FULL FLUSH point before
// every tar record, so decompression can start cold at any record's compressed
// byte offset. A companion SQLite index (the `tarindex` table) maps each archive
// path to a "<block> <offset> <length>" triple, where <offset> is the compressed
// byte offset of the flush point and <length> is the record size in 512-byte tar
// blocks. To read one file: seek to <offset>, raw-inflate <length>*512 bytes
// (a fresh deflate stream starts at the flush point → `-MAX_WBITS` / 'deflate-raw'),
// then parse those bytes as a single tar entry and return its data.
//
// This module is dependency-light and isomorphic: the read engine uses only
// DecompressionStream + TextDecoder (both global in browsers and in node ≥18), so
// it is unit-tested under node (tarix.test.mjs) against a real tarix fixture. The
// platform glue is injected: an `index` adapter (the tarindex lookup — sqlite-wasm
// in the browser via openTarixIndex(); node:sqlite in the test) and a `getRange`
// adapter (random access into the archive — an OPFS File.slice in the browser; a
// byte-slice in the test). Mirrors the C++ split between TarixArchive (engine) and
// its Database-backed index.

const TAR_BLOCK_SIZE = 512;
// Upper bound for a single record, guarding against corrupt index entries
// (tarixarchive.cpp:21).
const MAX_RECORD_SIZE = 64 * 1024 * 1024;
const MAX_BLOCK_COUNT = MAX_RECORD_SIZE / TAR_BLOCK_SIZE;

// ── tar entry parsing (a focused subset of feeds.mjs parseTar) ─────────────────
// The inflated record is one file, possibly preceded by a GNU long-name ('L') or
// pax ('x'/'g') metadata header — libarchive consumes those transparently and
// returns the real file first (tarixarchive.cpp:69-96 readTarEntry). We do the
// same: skip metadata headers, return the first regular file's bytes.

function tarField(u8, off, len) {
    let end = off;
    const max = off + len;
    while (end < max && u8[end] !== 0) end++;
    return new TextDecoder().decode(u8.subarray(off, end));
}
function tarOctal(u8, off, len) {
    const s = tarField(u8, off, len).trim();
    return s ? parseInt(s, 8) || 0 : 0;
}

// Parse the inflated record bytes and return the first regular file's data, or
// null. `tar` is exactly <length>*512 bytes (header[s] + data + padding).
function readTarEntry(tar) {
    let p = 0;
    let nextName = null; // pending GNU/pax long name (unused for the return, but advances correctly)
    while (p + TAR_BLOCK_SIZE <= tar.length) {
        // End-of-archive: a zero block.
        let zero = true;
        for (let i = 0; i < TAR_BLOCK_SIZE; i++) { if (tar[p + i] !== 0) { zero = false; break; } }
        if (zero) break;

        const size = tarOctal(tar, p + 124, 12);
        const type = String.fromCharCode(tar[p + 156]);
        const dataStart = p + TAR_BLOCK_SIZE;
        const dataEnd = dataStart + size;

        if (type === 'L') {
            nextName = tarField(tar, dataStart, size).replace(/\0+$/, '');
        } else if (type === 'x' || type === 'g') {
            const rec = new TextDecoder().decode(tar.subarray(dataStart, dataEnd));
            const m = rec.match(/\d+ path=([^\n]*)\n/);
            if (m) nextName = m[1];
        } else if (type === '0' || type === '\0' || type === '') {
            // Regular file — the record's payload. Mirror the C++ bounds check
            // (size >= 0 && size < tar length) before slicing.
            void nextName;
            if (size < 0 || dataEnd > tar.length) return null;
            return tar.slice(dataStart, dataEnd);
        } else {
            nextName = null; // dir / symlink / etc. — not expected inside a record
        }
        p = dataEnd + ((TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE);
    }
    return null;
}

// ── raw inflate from a flush point ─────────────────────────────────────────────
// Inflate exactly `rawSize` output bytes of a raw-deflate stream starting at
// `offset`, pulling compressed input on demand via getRange and stopping as soon
// as we have enough (so a mid-archive record never decompresses the whole file —
// the point of tarix). Mirrors inflateFrom (tarixarchive.cpp:23-67), which loops
// 64 KiB input chunks until the output buffer is full.
async function inflateRecord(getRange, offset, rawSize) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const out = new Uint8Array(rawSize);
    let produced = 0;
    let stop = false;

    // Feed compressed input from `offset` forward until we have enough output.
    // We never close() the writer (that would finalize the deflate stream and, since
    // we stop mid-archive, throw "unexpected end of file"); instead we abort() it
    // in the teardown. Write errors after the reader is torn down are benign and
    // swallowed.
    const CHUNK = 64 * 1024;
    const pump = (async () => {
        let pos = offset;
        let eof = false;
        while (!stop) {
            const chunk = await getRange(pos, CHUNK);
            if (!chunk || chunk.byteLength === 0) { eof = true; break; }
            pos += chunk.byteLength;
            await writer.write(chunk);
            if (chunk.byteLength < CHUNK) { eof = true; break; } // reached archive end
        }
        // If we ran out of input before the reader had enough, close() so the
        // readable terminates (otherwise reader.read() would hang). This finalizes
        // the deflate stream and may throw on a truncated tail — benign, swallowed.
        if (eof && !stop) { try { await writer.close(); } catch { /* truncated tail */ } }
    })();
    pump.catch(() => {});

    try {
        while (produced < rawSize) {
            const { done, value } = await reader.read();
            if (done) break;
            const take = value.subarray(0, Math.min(rawSize - produced, value.byteLength));
            out.set(take, produced);
            produced += take.byteLength;
        }
    } catch { /* decoder error mid-stream → short read, handled by the size check */ }

    stop = true;
    try { await reader.cancel(); } catch { /* already closed */ }
    try { await writer.abort(); } catch { /* already errored/closed */ }
    await pump.catch(() => {});

    return out.subarray(0, produced);
}

// ── TarixArchive ───────────────────────────────────────────────────────────────
// Engine equivalent of Zeal::Util::TarixArchive. Constructed from injected glue:
//   index:    { rootPrefix, lookup(storedPath) -> "block offset length" | null,
//               sampleDocPath() -> stored Documents path | null }
//   getRange: (offset, length) -> Uint8Array (≤ length bytes; fewer at EOF)
// Paths passed to exists()/read() are archive-root-relative (e.g.
// "Contents/Resources/Documents/index.html"); rootPrefix is prepended, exactly as
// the C++ does (tarixarchive.cpp:124-133, 170-178).
export class TarixArchive {
    #index;
    #getRange;

    constructor({ index, getRange }) {
        if (!index || typeof index.lookup !== 'function') {
            throw new Error('TarixArchive requires an index with lookup()/rootPrefix.');
        }
        if (typeof getRange !== 'function') {
            throw new Error('TarixArchive requires a getRange(offset, length) function.');
        }
        this.#index = index;
        this.#getRange = getRange;
    }

    get rootPrefix() { return this.#index.rootPrefix || ''; }

    exists(path) {
        return Boolean(this.#index.lookup((this.#index.rootPrefix || '') + path));
    }

    // Read one archive-root-relative file. Returns a Uint8Array, or null if the
    // path is absent or the record is unreadable/corrupt.
    async read(path) {
        return this.#readRecord(this.#index.lookup((this.#index.rootPrefix || '') + path));
    }

    // Read back one indexed document to confirm the index matches the archive
    // (tarixarchive.cpp:151-168). Used by the installer to decide whether the
    // tarix index is usable or to fall back to a full extract.
    async verify() {
        const storedPath = this.#index.sampleDocPath ? this.#index.sampleDocPath() : null;
        if (!storedPath) return false;
        const rec = await this.#readRecord(this.#index.lookup(storedPath));
        return rec != null && rec.byteLength > 0;
    }

    // hash = "<block> <offset> <length>"; <offset> compressed byte offset,
    // <length> record size in 512-byte blocks (tarixarchive.cpp:180-207).
    async #readRecord(hash) {
        if (typeof hash !== 'string') return null;
        const fields = hash.trim().split(/\s+/);
        if (fields.length !== 3) return null;

        const offset = Number(fields[1]);
        const blockCount = Number(fields[2]);
        if (!Number.isInteger(offset) || !Number.isInteger(blockCount)) return null;
        if (offset < 0 || blockCount < 1 || blockCount > MAX_BLOCK_COUNT) return null;

        const rawSize = blockCount * TAR_BLOCK_SIZE;
        const tar = await inflateRecord(this.#getRange, offset, rawSize);
        if (tar.length !== rawSize) return null; // short/garbled record

        return readTarEntry(tar);
    }
}

// ── browser glue: open the tarindex from sqlite-wasm ───────────────────────────
// Deserializes a tarixIndex.db (the SQLite index) into an in-memory sqlite-wasm DB
// — the same deserialize pattern registry.mjs/docpack.mjs use for .dsidx — and
// exposes the { rootPrefix, lookup, sampleDocPath, close } index adapter the
// engine wants. Queries mirror tarixarchive.cpp verbatim.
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

    const lookup = (storedPath) => {
        let hash = null;
        db.exec({
            sql: 'SELECT hash FROM tarindex WHERE path = ?',
            bind: [storedPath], rowMode: 'array',
            callback: (r) => { hash = r[0]; },
        });
        return hash;
    };

    const sampleDocPath = () => {
        let path = null;
        db.exec({
            sql: "SELECT path FROM tarindex WHERE path LIKE '%/Contents/Resources/Documents/%' AND hash <> '' LIMIT 1",
            rowMode: 'array',
            callback: (r) => { path = r[0]; },
        });
        return path;
    };

    return { rootPrefix, lookup, sampleDocPath, close: () => db.close() };
}

// getRange over an OPFS/File-like object exposing .slice(start, end).arrayBuffer().
export function fileRange(file) {
    return async (offset, length) => {
        const blob = file.slice(offset, offset + length);
        return new Uint8Array(await blob.arrayBuffer());
    };
}

// Convenience: open a TarixArchive from a sqlite-wasm handle, the index bytes, and
// a File-like archive. Returns { archive, close }.
export function openTarixArchive(sqlite3, indexBytes, archiveFile) {
    const index = openTarixIndex(sqlite3, indexBytes);
    const archive = new TarixArchive({ index, getRange: fileRange(archiveFile) });
    return { archive, close: index.close };
}
