// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// OPFS storage — the persistence layer (SPEC §8.1). Every installed docset is
// ONE docdb file (docdb.mjs), keyed by docset id:
//
//   docsets/index.json         -- the manifest: { docsets: [meta] }, each meta
//                                 carrying `docdb: 1` and `documents: ''`
//   docsets/<docsetId>/doc.docdb
//
// The registry reads the docdb bytes through the Service Worker
// (/zeal-docset/<id>/doc.docdb → this file) and deserializes them into an
// in-memory sqlite-wasm database; sqlite never touches OPFS directly, so no
// worker / OPFS-VFS topology is needed. OPFS is pure storage.
//
// Older builds stored each docset as an exploded .docset tree (a .dsidx plus a
// Documents/ folder, or a docpack/tarix variant). Those can't be read any more:
// clearLegacy() removes them at boot.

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

// The parsed manifest (docsets/index.json) from OPFS; [] when there is none
// (a fresh profile).
export async function listDocsets() {
    if (!(await exists('docsets/index.json'))) return [];
    return JSON.parse(await readText('docsets/index.json')).docsets || [];
}

// Every manifest change (install, remove, legacy clear) is a read-modify-write
// of docsets/index.json. They run one at a time through this chain, so two
// installs, or a remove during a download, can't interleave and drop an entry.
let manifestChain = Promise.resolve();
function withManifestLock(fn) {
    const run = manifestChain.then(fn, fn);
    manifestChain = run.catch(() => {});
    return run;
}

async function writeManifest(list) {
    await writeFile('docsets/index.json', JSON.stringify({ docsets: list }, null, 2));
}

// ── Writes ───────────────────────────────────────────────────────────────────
// writeFile is the single write primitive; every OPFS write goes through it so
// the storage contract stays in this module.
export async function writeFile(path, data) {
    const { dir, leaf } = await walk(await root(), path, { create: true });
    const fh = await dir.getFileHandle(leaf, { create: true });
    const w = await fh.createWritable();
    try { await w.write(data); }
    catch (e) { await w.abort().catch(() => {}); throw e; }   // discard: the file keeps its old bytes
    await w.close();
}

// The manifest entry for an installed docdb docset. Only display identity and
// provenance are kept; bundle paths (index, documents, path) don't apply.
// Catalog installs also record which catalog build they are (doc, version,
// release, sha256, catalogUrl), so the dialog can tell when an update exists.
const MANIFEST_KEYS = ['id', 'name', 'color', 'icon', 'title', 'doc', 'version', 'release', 'sha256', 'catalogUrl'];
function manifestEntry(meta) {
    const out = {};
    for (const k of MANIFEST_KEYS) if (meta[k] != null) out[k] = meta[k];
    out.documents = '';
    out.docdb = 1;
    return out;
}

// Install (or replace) a docset: write its docdb as docsets/<id>/doc.docdb,
// then upsert its manifest entry. Replacing is safe: nothing is deleted first,
// and a writable stream only swaps its bytes into the file on close(), so a write
// that fails (quota, crash) leaves the previous doc.docdb as it was. Anything
// else left in the directory (an older layout) is cleared after the swap. The
// manifest is written LAST so a crash mid-write never lists a docset whose file
// isn't there. Returns the manifest entry (what registry.addDocset takes).
export async function installDocDb(meta, bytes) {
    if (!meta || !meta.id) throw new Error('installDocDb: meta.id is required');
    const entry = manifestEntry(meta);
    return withManifestLock(async () => {
        await writeFile(`docsets/${entry.id}/doc.docdb`, bytes);
        const dir = await (await (await root()).getDirectoryHandle('docsets')).getDirectoryHandle(entry.id);
        for await (const name of dir.keys()) {
            if (name !== 'doc.docdb') await dir.removeEntry(name, { recursive: true });
        }
        const list = (await listDocsets()).filter((m) => m.id !== entry.id);
        list.push(entry);
        await writeManifest(list);
        return entry;
    });
}

// Remove every docset an older build installed (a manifest entry without
// `docdb`) together with its directory. Returns the removed docsets' names, so
// the caller can tell the user once; [] when there was nothing to clear.
export function clearLegacy() {
    return withManifestLock(async () => {
        const list = await listDocsets();
        const legacy = list.filter((m) => !m.docdb);
        if (!legacy.length) return [];
        for (const m of legacy) if (m.id) await removePath(`docsets/${m.id}`);
        await writeManifest(list.filter((m) => m.docdb));
        return legacy.map((m) => m.name || m.id);
    });
}

// ── Removal ──────────────────────────────────────────────────────────────────
// `removePath` is the single delete primitive (parent dir + recursive
// removeEntry, the OPFS analogue of `rm -r`). An update is a re-install over the
// same id (installDocDb replaces, registry.addDocset replaces).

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

// Uninstall a docset: remove its directory and rewrite the manifest without it.
// Returns the new docset list. The caller (app.js) drops it from the live
// registry.
export function removeDocset(id) {
    return withManifestLock(async () => {
        await removePath(`docsets/${id}`);
            const list = (await listDocsets()).filter((m) => m.id !== id);
            await writeManifest(list);
            return list;
    });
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
