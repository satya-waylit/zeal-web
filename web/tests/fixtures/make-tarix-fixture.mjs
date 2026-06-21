// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Builds a real tarix fixture — a docset .tgz where every tar record begins at an
// independently raw-inflatable boundary, plus the companion SQLite `tarindex`
// mapping each archive path to its "<block> <offset> <length>" triple. This is the
// on-disk shape Dash's `tarix` tool produces and that web/tarix.mjs (port of
// tarixarchive.cpp) reads.
//
// Dash's tarix inserts a zlib FULL FLUSH before every record; we instead emit each
// record as its own run of STORED (uncompressed) deflate blocks. The two are
// functionally identical for the reader — both give a byte-aligned point where a
// fresh `-MAX_WBITS` raw inflate can start cold — but stored blocks let us compute
// every record's compressed offset exactly (no dependence on zlib's async flush
// timing). The result is still a single valid gzip, so a plain `tar xzf` works,
// mirroring extractor.cpp's full-extract fallback.
//
// Used by web/tarix.test.mjs (engine round-trip under node) and by the e2e
// tarix.spec.mjs setup.

import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const BLOCK = 512;
const enc = new TextEncoder();

function octal(n, len) {
    // (len-1) octal digits, zero-padded, then a trailing NUL.
    return n.toString(8).padStart(len - 1, '0') + '\0';
}

function setStr(buf, s, off, len) {
    buf.set(enc.encode(s).subarray(0, len), off);
}

// A minimal ustar header block (512 bytes).
function header(name, size, typeflag) {
    const h = new Uint8Array(BLOCK);
    setStr(h, name, 0, 100);
    setStr(h, octal(0o644, 8), 100, 8);
    setStr(h, octal(0, 8), 108, 8);
    setStr(h, octal(0, 8), 116, 8);
    setStr(h, octal(size, 12), 124, 12);
    setStr(h, octal(0, 12), 136, 12);
    for (let i = 148; i < 156; i++) h[i] = 0x20; // checksum field = spaces while summing
    h[156] = typeflag.charCodeAt(0);
    setStr(h, 'ustar\0', 257, 6);
    setStr(h, '00', 263, 2);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += h[i];
    setStr(h, sum.toString(8).padStart(6, '0') + '\0 ', 148, 8); // 6 octal + NUL + space
    return h;
}

function pad512(bytes) {
    const padded = ((bytes.length + BLOCK - 1) / BLOCK | 0) * BLOCK;
    const out = new Uint8Array(padded);
    out.set(bytes);
    return out;
}

function concat(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
}

// One tar record for `fullName` → `data`. Names over 100 bytes get a GNU long-name
// ('L') header in front, so the reader's long-name skip is exercised.
function record(fullName, data) {
    if (enc.encode(fullName).length > 100) {
        const nameBytes = enc.encode(fullName + '\0');
        return concat([
            header('././@LongLink', nameBytes.length, 'L'),
            pad512(nameBytes),
            header(fullName.slice(0, 100), data.length, '0'),
            pad512(data),
        ]);
    }
    return concat([header(fullName, data.length, '0'), pad512(data)]);
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function le32(n) {
    return new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
}

// Encode `parts` as runs of stored deflate blocks (one run per part), then a final
// empty block. Returns the deflate bytes and the byte offset of each part's first
// block within the deflate stream.
function storedDeflate(parts) {
    const chunks = [];
    let len = 0;
    const offsets = [];
    for (const part of parts) {
        offsets.push(len);
        let o = 0;
        do {
            const n = Math.min(0xffff, part.length - o);
            chunks.push(new Uint8Array([0x00, n & 0xff, (n >> 8) & 0xff, ~n & 0xff, (~n >> 8) & 0xff]));
            chunks.push(part.subarray(o, o + n));
            len += 5 + n;
            o += n;
        } while (o < part.length);
    }
    chunks.push(new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff])); // BFINAL stored, len 0
    len += 5;
    return { deflate: concat(chunks), offsets };
}

// Wrap record byte-arrays (plus the end-of-archive zero blocks) into one valid
// .tgz. Returns the bytes and each record's COMPRESSED offset (where a fresh raw
// inflate can start).
function buildTgz(records) {
    const parts = [...records, new Uint8Array(BLOCK * 2)]; // + end-of-archive zero blocks
    const { deflate, offsets } = storedDeflate(parts);
    const uncompressed = concat(parts);
    const GZIP_HEADER = new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0x00, 0xff]);
    const tgz = concat([GZIP_HEADER, deflate, le32(crc32(uncompressed)), le32(uncompressed.length >>> 0)]);
    const recordOffsets = offsets.slice(0, records.length).map((o) => o + GZIP_HEADER.length);
    return { tgz, offsets: recordOffsets };
}

function buildIndexDb(entries) {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE tarindex (path TEXT PRIMARY KEY, hash TEXT, hashtype INTEGER)');
    const ins = db.prepare('INSERT INTO tarindex (path, hash) VALUES (?, ?)');
    let block = 0;
    for (const e of entries) {
        ins.run(e.path, `${block} ${e.offset} ${e.blockCount}`);
        block += e.blockCount; // uncompressed tar block index (the reader ignores it)
    }
    const bytes = db.serialize();
    db.close();
    return bytes;
}

// files: [{ path: '<root-relative>', data: string|Uint8Array }]
// Returns { tgz, indexDb, docsetName, root, entries } where root is '<Name>.docset'
// and entries carry the absolute archive path + offset/blockCount.
export async function buildTarixFixture(files, { docsetName = 'Fixture' } = {}) {
    const root = `${docsetName}.docset`;
    const recs = [];
    const meta = [];
    for (const f of files) {
        const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
        const fullName = `${root}/${f.path}`;
        const rec = record(fullName, data);
        recs.push(rec);
        meta.push({ path: fullName, blockCount: rec.length / BLOCK });
    }
    const { tgz, offsets } = buildTgz(recs);
    const entries = meta.map((m, i) => ({ ...m, offset: offsets[i] }));
    const indexDb = buildIndexDb(entries);
    return { tgz, indexDb, docsetName, root, entries };
}
