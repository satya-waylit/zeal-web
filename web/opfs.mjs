// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// OPFS storage — the persistence layer for M4 (SPEC §8.1). Every docset bundle
// (its meta.json, the docSet.dsidx bytes, and the whole Documents/ tree) lives
// in the Origin Private File System, keyed by docset id, mirroring the on-disk
// .docset layout so it stays the shared contract with Electron (M7) and
// FS-import (M5).
//
// OPFS layout (under the origin's private root):
//   docsets/index.json                     -- the manifest (copied from the seed)
//   docsets/<docsetId>/meta.json           -- per-docset metadata
//   docsets/<docsetId>/<relPath>           -- every bundle file, where relPath is
//     the bundle-relative path verbatim, e.g.
//       Contents/Resources/docSet.dsidx
//       Contents/Resources/Documents/builtins/echo.html
//       Contents/Resources/Documents/_doc.css
//
// The id-keyed first segment (not the bundle dir name like "Bash.docset") is the
// stable identity; relPath after it is the bundle layout 1:1. This is what both
// the registry's resolveUrl seam and the service worker map onto.
//
// ── sqlite-wasm topology decision (SPEC §8.1 sub-task) ────────────────────────
// We DELIBERATELY do NOT open the .dsidx through sqlite-wasm's OPFS VFS. Instead
// the registry reads the raw .dsidx bytes from OPFS (readBytes below) and
// sqlite3_deserialize's them into an in-memory DB — exactly as the M3 loader
// already did from the dev server. Rationale:
//   - ZDash docsets need `CREATE VIEW searchIndex …` at load; with the OPFS VFS
//     that is a WRITE and the VFS requires writes to run in a Worker (§8.1),
//     adding a whole worker/connection-ownership topology for no benefit here.
//   - Reading bytes once and deserializing is simpler, has zero OPFS write
//     contention, and keeps the search core (which expects a plain in-memory DB)
//     untouched. The .dsidx is small (~180 KB) so the byte read is trivial.
// OPFS is therefore pure storage; sqlite never touches it directly.

import { buildPack, isPackable, PACK_RELPATH } from './docpack.mjs';

// Is OPFS available in this context? (Secure context + browser support.)
export function opfsSupported() {
    return typeof navigator !== 'undefined'
        && navigator.storage && typeof navigator.storage.getDirectory === 'function';
}

// Resolve a slash-separated path under the OPFS root to its parent directory
// handle + leaf name, creating intermediate dirs when `create` is set.
async function walk(root, path, { create = false } = {}) {
    const parts = path.split('/').filter(Boolean);
    const leaf = parts.pop();
    let dir = root;
    for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
    return { dir, leaf };
}

// Get the OPFS root directory handle.
async function root() { return navigator.storage.getDirectory(); }

// ── Reads ────────────────────────────────────────────────────────────────────

// Read a file's raw bytes (Uint8Array). Throws if absent (NotFoundError).
export async function readBytes(path) {
    const { dir, leaf } = await walk(await root(), path);
    const fh = await dir.getFileHandle(leaf);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
}

// Return the File object for an OPFS path WITHOUT reading it into memory, so the
// caller can do bounded random-access reads via File.slice(start,end).arrayBuffer()
// — used by the tarix reader to seek into a retained archive (web/tarix.mjs).
export async function getFile(path) {
    const { dir, leaf } = await walk(await root(), path);
    const fh = await dir.getFileHandle(leaf);
    return fh.getFile();
}

// Read a file as UTF-8 text. Throws if absent.
export async function readText(path) {
    const { dir, leaf } = await walk(await root(), path);
    const fh = await dir.getFileHandle(leaf);
    return (await fh.getFile()).text();
}

// Does a file exist at this OPFS path?
export async function exists(path) {
    try {
        const { dir, leaf } = await walk(await root(), path);
        await dir.getFileHandle(leaf);
        return true;
    } catch { return false; }
}

// Bounded-concurrency map — run `fn` over `items` at most `limit` at a time,
// preserving result order. The seed + FS-import are thousands of tiny
// independent reads/writes; doing them one-at-a-time (the old serial loops) is
// the slowness. A small pool overlaps the awaits without unbounded fan-out.
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}
const WRITE_CONCURRENCY = 8;   // parallel OPFS writes
const FETCH_CONCURRENCY = 8;   // parallel network fetches during background seed

// Write many { path, data } entries to OPFS in parallel (bounded). Reports
// per-file progress. The single-write contract still lives in writeFile.
export async function writeFiles(entries, onProgress) {
    let done = 0;
    await mapLimit(entries, WRITE_CONCURRENCY, async ({ path, data }) => {
        await writeFile(path, data);
        onProgress?.({ done: ++done, total: entries.length });
    });
}

// The parsed manifest (docsets/index.json) from OPFS.
export async function listDocsets() {
    return JSON.parse(await readText('docsets/index.json')).docsets;
}

// ── Writes (seeding + the M5 FS-import entry point) ───────────────────────────
//
// writeFile is the single documented write primitive. M5 (File System Access
// import) builds on it: after the user picks a .docset folder, walk it and call
// writeFile('docsets/<id>/<relPath>', bytes) for meta.json, the .dsidx, and each
// Documents/ file, then append the new docset to docsets/index.json (rewrite it
// via writeFile too). No other module needs OPFS write access — keep imports
// going through here so the storage contract stays in one place.
export async function writeFile(path, data) {
    const { dir, leaf } = await walk(await root(), path, { create: true });
    const fh = await dir.getFileHandle(leaf, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
}

// Import a whole docset into OPFS from an iterable of { relPath, data } entries
// (relPath = bundle-relative, e.g. "Contents/Resources/Documents/x.html").
// This is the high-level entry point M5's FS-import calls per picked bundle;
// the caller is responsible for also updating docsets/index.json afterwards.
// `meta` is the docset's index.json manifest entry (must carry a stable `id`).
export async function importDocset(meta, entries, onProgress) {
    await writeFile(`docsets/${meta.id}/meta.json`, JSON.stringify(meta, null, 2));
    // Parallel writes (bounded) — a real docset is thousands of small files; the
    // old serial loop dominated import time.
    await writeFiles(
        entries.map(({ relPath, data }) => ({ path: `docsets/${meta.id}/${relPath}`, data })),
        onProgress);
}

// PACKED import — the fast path (see docpack.mjs). Instead of exploding the
// bundle into thousands of OPFS files (importDocset above), pack the whole
// Documents/ tree + assets into ONE SQLite "blob store" file and write that as a
// single OPFS file. Only the two files the rest of the system reads standalone
// (the .dsidx + meta.json) stay as their own files. Turns thousands of
// create+flush round-trips into one big write. `sqlite3` is the initialized
// engine module (app.js already holds it). Returns a small stats object.
//   onProgress({ phase, done, total }) — 'pack' (building) then 'written'.
export async function importDocsetPacked(sqlite3, meta, entries, onProgress) {
    await writeFile(`docsets/${meta.id}/meta.json`, JSON.stringify(meta, null, 2));

    const standalone = entries.filter((e) => !isPackable(e.relPath));
    const packable = entries.filter((e) => isPackable(e.relPath));

    // The .dsidx (and any other non-packable) stay as plain files — few + needed
    // directly by the registry / SW. Written in parallel (there are only a few).
    await writeFiles(
        standalone.map(({ relPath, data }) => ({ path: `docsets/${meta.id}/${relPath}`, data })));

    // Build the blob store in memory, then one OPFS write for the whole tree.
    onProgress?.({ phase: 'pack', done: 0, total: packable.length });
    const packBytes = buildPack(sqlite3, packable);
    await writeFile(`docsets/${meta.id}/${PACK_RELPATH}`, packBytes);
    onProgress?.({ phase: 'written', done: packable.length, total: packable.length });

    return { packed: packable.length, standalone: standalone.length, packBytes: packBytes.byteLength };
}

// TARIX import — the partial-extract path (extractor.cpp installTarixDocset, via
// web/tarix.mjs). Unlike the packed/full paths, the Documents/ tree is NOT stored:
// only the small metadata files (the .dsidx the registry reads via the SW, plus
// meta.json / Info.plist / icon) land as plain OPFS files, and the compressed .tgz
// + its SQLite index are retained so documents are served on demand. This is the
// storage win — a tarix docset costs ~its download size instead of the exploded
// tree. `meta.tarix` must be set by the caller.
export const TARIX_ARCHIVE = 'tarix.tgz';
export const TARIX_INDEX = 'tarixIndex.db';

export async function importDocsetTarix(meta, entries, archiveBytes, indexBytes, onProgress) {
    await writeFile(`docsets/${meta.id}/meta.json`, JSON.stringify(meta, null, 2));
    await writeFiles(
        entries.map(({ relPath, data }) => ({ path: `docsets/${meta.id}/${relPath}`, data })));
    onProgress?.({ phase: 'archive' });
    await writeFile(`docsets/${meta.id}/${TARIX_ARCHIVE}`, archiveBytes);
    await writeFile(`docsets/${meta.id}/${TARIX_INDEX}`, indexBytes);
    onProgress?.({ phase: 'written' });
    return { files: entries.length, archiveBytes: archiveBytes.byteLength };
}

// ── Seeding (index-first, then documents in the background) ────────────────────
//
// On first run OPFS is empty; populate it from the bundles the dev server still
// ships under web/docsets/ so the demo is self-installing. Subsequent loads find
// docsets/index.json present and skip the network entirely.
//
// The seed is split in TWO so the app is usable fast:
//   1. seedIndex()     — writes only each docset's meta.json + .dsidx (small,
//      ~180 KB each). This is all the registry needs to make SEARCH live, so it
//      is on the critical path; the old seed blocked boot on the whole ~8 MB
//      Documents/ tree (and then did a full page reload) before anything worked.
//   2. seedDocuments() — streams the Documents/ HTML into OPFS AFTER the UI is
//      up. While it runs, any page the user opens that isn't in OPFS yet is
//      served by the Service Worker from the origin (dev server) as a fallback
//      (see sw.js fetchOriginDoc). Resumable: a per-docset marker + per-file
//      existence check let an interrupted seed pick up where it left off.
//
// Because a static server can't list directories and we may not add sidecar
// file-lists to the read-only source bundles, the seed is SELF-DISCOVERING: the
// caller supplies a `listBundleFiles(m, dsidxBytes)` callback that returns every
// bundle-relative file path for a docset. app.js implements it by deserializing
// the .dsidx and reading the `path` column (the Documents/ files), plus the
// fixed files (_doc.css). The .dsidx and meta.json paths are fixed by the
// manifest, so the seeder handles those itself.

// Has OPFS already been seeded?
export async function isSeeded() {
    return exists('docsets/index.json');
}

// Seed ONLY the index (per-docset meta.json + .dsidx) plus the manifest marker.
// Fast and on the critical path: this is everything the registry needs to make
// search usable. Documents are streamed later by seedDocuments(). Returns true
// if it seeded, false if already present. Idempotent (gated by isSeeded()).
//   manifest        : the parsed index.json ({ docsets:[...] }).
//   fetchBytes(url) : async (url) -> Uint8Array (a network fetch in app.js).
export async function seedIndex(manifest, fetchBytes) {
    if (await isSeeded()) return false;

    for (const m of manifest.docsets) {
        const metaBytes = await fetchBytes(`${m.path}/Contents/meta.json`);
        await writeFile(`docsets/${m.id}/Contents/meta.json`, metaBytes);
        const dsidxBytes = await fetchBytes(`${m.path}/${m.index}`);
        await writeFile(`docsets/${m.id}/${m.index}`, dsidxBytes);
    }

    // Write the manifest LAST: it is the seeded marker (isSeeded), so a crash
    // mid-seed leaves OPFS un-marked and the next load re-seeds cleanly.
    await writeFile('docsets/index.json', JSON.stringify({ docsets: manifest.docsets }, null, 2));
    return true;
}

// Per-docset "documents fully copied" marker. Lets a completed doc seed be
// skipped on later loads, and an interrupted one resume (per-file existence
// check below covers the partial-docset case).
const docsDoneMarker = (id) => `docsets/${id}/.docs-complete`;
export const docsSeeded = (id) => exists(docsDoneMarker(id));

// Stream every docset's Documents/ tree into OPFS, in the BACKGROUND, after the
// index seed has made search usable. Self-discovering via listBundleFiles (it
// deserializes the .dsidx to enumerate the Documents/ + asset paths). Skips
// docsets already complete and files already present, so it is safe to re-run
// after an interruption. Fetches + writes run in parallel (bounded).
//   manifest        : { docsets:[...] }.
//   fetchBytes(url) : async (url) -> Uint8Array.
//   listBundleFiles : async (m, dsidxBytes) -> string[] of bundle-relative paths
//                     (NOT meta.json/.dsidx — those are already seeded).
//   onProgress      : optional ({ docset, done, total }) reporter.
export async function seedDocuments(manifest, fetchBytes, listBundleFiles, onProgress) {
    for (const m of manifest.docsets) {
        if (await docsSeeded(m.id)) continue;
        // The .dsidx is already in OPFS (seedIndex); read it back to enumerate.
        let dsidxBytes;
        try { dsidxBytes = await readBytes(`docsets/${m.id}/${m.index}`); }
        catch { dsidxBytes = await fetchBytes(`${m.path}/${m.index}`); }
        const files = await listBundleFiles(m, dsidxBytes);

        let done = 0;
        await mapLimit(files, FETCH_CONCURRENCY, async (rel) => {
            const dest = `docsets/${m.id}/${rel}`;
            if (!(await exists(dest))) {                 // resume: skip done files
                // Tolerate a per-file miss (e.g. an FS-imported docset whose
                // files already live in OPFS and have no origin to fetch from, or
                // a dsidx that references a file the bundle didn't ship): skip it
                // rather than aborting the whole seed or storing a 404 body.
                try {
                    const bytes = await fetchBytes(`${m.path}/${rel}`);
                    await writeFile(dest, bytes);
                } catch (e) { console.warn('[zeal] seed skip', dest, e.message); }
            }
            onProgress?.({ docset: m.name, done: ++done, total: files.length });
        });
        await writeFile(docsDoneMarker(m.id), new Uint8Array([1]));
    }
}

// ── Removal + lifecycle (delete / update) ─────────────────────────────────────
//
// The mirror of importDocset: drop a docset's whole id-keyed subtree from OPFS.
// `removePath` is the single delete primitive (parent dir + recursive removeEntry,
// the OPFS analogue of `rm -r`); `removeDocset` uses it and then rewrites the
// manifest so the deleted docset is gone on the next load too. An update is just
// a re-import over the same id (importDocsetPacked overwrites, registry.addDocset
// replaces) — no separate "update" write path is needed in OPFS.

// Recursively remove a slash-separated OPFS path (file or directory). Idempotent:
// a missing path is not an error (mirrors `rm -f`).
export async function removePath(path) {
    try {
        const { dir, leaf } = await walk(await root(), path);
        await dir.removeEntry(leaf, { recursive: true });
    } catch (e) {
        if (e && e.name === 'NotFoundError') return;   // already gone
        throw e;
    }
}

// Uninstall a docset: remove its id-keyed bundle subtree and rewrite the manifest
// without it. Returns the new docset list. The caller (app.js) is responsible for
// dropping it from the live registry + any cached pack handle.
export async function removeDocset(id) {
    await removePath(`docsets/${id}`);
    const list = (await listDocsets()).filter((m) => m.id !== id);
    await writeFile('docsets/index.json', JSON.stringify({ docsets: list }, null, 2));
    return list;
}

// Best-effort storage usage ({ usage, quota } in bytes, or null) for the manage
// UI's "X MB of Y" line. navigator.storage.estimate is origin-wide (OPFS + caches
// + IndexedDB), which is what the user cares about for "how full am I".
export async function estimate() {
    try { return (await navigator.storage?.estimate?.()) || null; }
    catch { return null; }
}

// Request durable storage so the browser won't evict OPFS under pressure
// (SPEC §8 — OPFS eviction sub-task). Returns the granted/persisted boolean.
export async function requestPersistence() {
    try {
        if (navigator.storage && navigator.storage.persist) {
            const already = await navigator.storage.persisted?.();
            if (already) return true;
            return await navigator.storage.persist();
        }
    } catch { /* fall through */ }
    return false;
}
