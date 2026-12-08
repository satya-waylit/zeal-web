// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// FS-import — the first acquisition path (SPEC §9.1). The user picks an unpacked
// `.docset` folder from their local disk; we walk it, find the bundle root, read
// every file under it, derive the docset identity (meta.json / Info.plist / dir
// name), and hand the result to the caller as { meta, entries } where each entry
// is { relPath, data } with relPath in the SAME bundle-relative shape the OPFS
// layout + Service Worker expect (Contents/Resources/...). The caller writes it
// to docset-convert.mjs + opfs.installDocDb and registers it live. This
// module does NO OPFS writing and NO registry mutation — it is pure picker +
// traversal + parsing, so it stays testable and the storage contract stays in
// opfs.mjs (see its writeFile docs).
//
// Two pickers, ONE import routine (collectFromFiles):
//   - File System Access API (window.showDirectoryPicker) — Chromium. Yields a
//     directory handle we recurse, flattening to the same {fullPath, getBytes}
//     file list the fallback produces.
//   - <input type="file" webkitdirectory> — Firefox/Safari (no FS Access API).
//     Yields a FileList whose entries carry `webkitRelativePath`; we map those to
//     the same file-list shape. This is the headless-testable path.
// Feature-detect with supportsDirectoryPicker(); app.js wires the right control.

// ── Feature detection ─────────────────────────────────────────────────────────

// Is the File System Access directory picker available? (Chromium, secure ctx.)
export function supportsDirectoryPicker() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

// Bounded-concurrency map (preserves order). The import reads thousands of small
// files; a small pool overlaps the awaits instead of going one-at-a-time.
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}
const READ_CONCURRENCY = 8;

// ── A normalized file list ──────────────────────────────────────────────────
// Both pickers are flattened to an array of { path, getBytes } where `path` is
// the slash-joined path RELATIVE to the directory the user picked (so the picked
// dir's own name is the first segment), and getBytes() lazily reads the bytes.
// Lazy reads matter: a huge docset has thousands of files and we only want to
// read the ones under the located bundle root, not everything the user picked.

// Recurse a File System Access directory handle into the normalized file list.
async function walkDirectoryHandle(dirHandle, prefix = dirHandle.name) {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
        const path = `${prefix}/${name}`;
        if (handle.kind === 'directory') {
            out.push(...await walkDirectoryHandle(handle, path));
        } else {
            out.push({ path, getBytes: async () => new Uint8Array(await (await handle.getFile()).arrayBuffer()) });
        }
    }
    return out;
}

// Map a webkitdirectory FileList into the normalized file list. Each File carries
// `webkitRelativePath` (e.g. "TestPkg.docset/Contents/Resources/docSet.dsidx"),
// which already begins with the picked dir's name — exactly our `path` shape.
function filesFromInput(fileList) {
    return [...fileList].map((file) => ({
        path: file.webkitRelativePath || file.name,
        getBytes: async () => new Uint8Array(await file.arrayBuffer()),
    }));
}

// ── Public pickers ──────────────────────────────────────────────────────────

// Show the OS directory picker (FS Access API) and return the normalized file
// list, or null if the user cancelled.
export async function pickDirectory() {
    let handle;
    try { handle = await window.showDirectoryPicker({ id: 'zeal-docset-import', mode: 'read' }); }
    catch (e) { if (e && e.name === 'AbortError') return null; throw e; }
    return walkDirectoryHandle(handle);
}

// ── Bundle-root detection ─────────────────────────────────────────────────────
// Be tolerant about what the user picked: the chosen dir may BE the `.docset`,
// may CONTAIN one (or several nested levels deep). The invariant that defines a
// bundle root is the presence of `Contents/Resources/docSet.dsidx`. We find the
// dsidx file, then the bundle root is the path two segments above it
// (…/<root>/Contents/Resources/docSet.dsidx). Case-insensitive (Dash/macOS).

function findBundleRoot(files) {
    // Locate the docSet.dsidx (case-insensitive) sitting under Contents/Resources.
    const dsidx = files.find((f) => /(^|\/)contents\/resources\/docset\.dsidx$/i.test(f.path));
    if (!dsidx) return null;
    // Root = the path with the trailing /Contents/Resources/docSet.dsidx removed.
    const root = dsidx.path.replace(/\/contents\/resources\/docset\.dsidx$/i, '');
    return root; // '' when the dsidx is at the very top (picked dir IS Resources' parent)
}

// ── XML-plist reader (tiny) ────────────────────────────────────────────────────
// Real third-party Dash docsets carry Contents/Info.plist instead of meta.json.
// It is an Apple XML property list whose top level is a <dict> of <key>…</key>
// followed by a value (<string>, <true/>, <false/>, <integer>…). We only need a
// few scalar keys, so a full plist parser is overkill — walk the <dict>'s direct
// children pairing each <key> with the following value element. DOMParser is
// available in the window context this runs in. Returns a flat object of the
// scalar keys we understand.
export function parsePlist(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Info.plist is not valid XML');
    const dict = doc.querySelector('plist > dict') || doc.querySelector('dict');
    if (!dict) return {};
    const out = {};
    // Direct element children only (nested dicts/arrays are ignored — we don't
    // need them). Pair each <key> with the next sibling value element.
    const kids = [...dict.children];
    for (let i = 0; i < kids.length; i++) {
        if (kids[i].tagName !== 'key') continue;
        const key = kids[i].textContent.trim();
        const val = kids[i + 1];
        if (!val) break;
        const tag = val.tagName.toLowerCase();
        if (tag === 'true') out[key] = true;
        else if (tag === 'false') out[key] = false;
        else if (tag === 'integer' || tag === 'real') out[key] = Number(val.textContent.trim());
        else if (tag === 'string') out[key] = val.textContent.trim();
        // arrays/dicts skipped on purpose; the next <key> resumes the scan.
    }
    return out;
}

// ── Metadata / id / color derivation ──────────────────────────────────────────

// Slugify an identifier or name into a stable, URL/OPFS-safe docset id.
function slugify(s) {
    return String(s).toLowerCase().trim()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'docset';
}

// Deterministic brand hue from the id: real third-party docsets ship no brand
// color, but the rail dot + selected-row edge need one. Hash the id to a hue and
// emit a pleasant colour (HSL 62% / 46%) as #rrggbb, so each docset still has a
// stable, distinct identity colour that registry.safeColor accepts (hex only).
// (If the bundle's own meta.json already carries a color, the caller keeps it.)
export function colorForId(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return hslToHex(h % 360, 0.62, 0.46);
}

// HSL (hue in degrees, s and l in 0..1) to #rrggbb.
function hslToHex(hue, s, l) {
    const a = s * Math.min(l, 1 - l);
    const ch = (n) => {
        const k = (n + hue / 30) % 12;
        const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(v * 255).toString(16).padStart(2, '0');
    };
    return `#${ch(0)}${ch(8)}${ch(4)}`;
}

// Ensure a unique id given a set of ids already in use. If `id` collides, suffix
// it with -2, -3, … so a re-import never silently clobbers a different docset.
// (Same-id replacement is a deliberate caller decision via the registry, not an
// accident here.) `taken` is a Set of existing ids.
export function uniqueId(id, taken) {
    if (!taken.has(id)) return id;
    for (let n = 2; ; n++) { const cand = `${id}-${n}`; if (!taken.has(cand)) return cand; }
}

// Derive the docset's meta.json-shaped identity from whatever the bundle carries.
// Preference order (SPEC §9.2):
//   1. an existing Contents/meta.json (our own bundle shape — trust it wholesale,
//      keeping its color/icon);
//   2. else Contents/Info.plist (real Dash) — CFBundleName / CFBundleIdentifier /
//      DashDocSetFamily;
//   3. else the folder name with `.docset` stripped.
// `id` is finalized (collision-resolved) by the caller via uniqueId; a color is
// derived from the id unless an existing meta.json supplied one.
//   bundleName : the bundle dir name (e.g. "TestPkg.docset"), for the fallback.
//   metaJson   : parsed Contents/meta.json (or null).
//   plist      : parsed Contents/Info.plist (or null).
function deriveMeta(bundleName, metaJson, plist) {
    const stripped = bundleName.replace(/\.docset$/i, '');
    // Fixed bundle-relative paths (our OPFS/SW layout). meta.json may override the
    // documents/index paths if it carries them.
    const FIXED = {
        index: 'Contents/Resources/docSet.dsidx',
        documents: 'Contents/Resources/Documents',
    };

    if (metaJson && metaJson.name) {
        // Our own bundle shape — take it as-is but normalize the must-haves.
        return {
            id: metaJson.id || slugify(metaJson.name),
            name: metaJson.name,
            color: metaJson.color || null,        // kept; caller fills if null
            icon: metaJson.icon || metaJson.name[0]?.toUpperCase() || '?',
            schema: metaJson.schema || null,      // registry re-detects anyway
            index: metaJson.index || FIXED.index,
            documents: metaJson.documents || FIXED.documents,
        };
    }

    if (plist && (plist.CFBundleName || plist.CFBundleIdentifier)) {
        const name = plist.CFBundleName || stripped;
        const rawId = plist.CFBundleIdentifier || name;
        return {
            id: slugify(rawId),
            name,
            color: null,
            icon: name[0]?.toUpperCase() || '?',
            schema: null,
            family: plist.DashDocSetFamily || null,
            index: FIXED.index,
            documents: FIXED.documents,
        };
    }

    // Last resort: the folder name.
    return {
        id: slugify(stripped),
        name: stripped,
        color: null,
        icon: stripped[0]?.toUpperCase() || '?',
        schema: null,
        index: FIXED.index,
        documents: FIXED.documents,
    };
}

// ── The one import routine ─────────────────────────────────────────────────────
// Take a normalized file list (from either picker), locate the bundle root,
// derive metadata, and read every file UNDER the bundle root into
// { relPath, data } entries with relPaths matching the OPFS/SW layout. Returns
//   { meta, entries, icon }  — meta is the finalized index.json/meta.json entry
//   (with a unique, color-filled id), entries feed docsetToDocDb, icon is an
//   optional { relPath, data } for icon.png if the bundle carried one.
// `existingIds` (Set) resolves id collisions; `onProgress({done,total,bytes})`
// reports read progress so the UI doesn't look frozen on a big docset. Throws a
// clear Error when the picked folder is not a docset (no docSet.dsidx).
export async function collectFromFiles(files, { existingIds = new Set(), onProgress } = {}) {
    const root = findBundleRoot(files);
    if (root === null) {
        throw new Error('No docSet.dsidx found — pick an unpacked .docset folder (or a folder containing one).');
    }
    const prefix = root ? `${root}/` : '';
    const bundleName = root ? root.split('/').pop() : (files[0]?.path.split('/')[0] || 'Imported.docset');

    // Every file at or under the bundle root; relPath is bundle-relative.
    const underRoot = files.filter((f) => f.path === root || f.path.startsWith(prefix) || (!root));
    const rel = (p) => (prefix ? p.slice(prefix.length) : p);

    // Find + parse the identity sources (don't include them blindly — meta.json /
    // Info.plist live at the bundle root under Contents/).
    const metaFile = underRoot.find((f) => /(^|\/)contents\/meta\.json$/i.test(rel(f.path)));
    const plistFile = underRoot.find((f) => /(^|\/)contents\/info\.plist$/i.test(rel(f.path)));
    let metaJson = null, plist = null;
    if (metaFile) { try { metaJson = JSON.parse(new TextDecoder().decode(await metaFile.getBytes())); } catch { /* ignore bad meta */ } }
    if (!metaJson && plistFile) { try { plist = parsePlist(new TextDecoder().decode(await plistFile.getBytes())); } catch { /* ignore bad plist */ } }

    const derived = deriveMeta(bundleName, metaJson, plist);
    const id = uniqueId(derived.id, existingIds);
    const color = derived.color || colorForId(id);

    // Collect the bundle files into { relPath, data }. Skip nothing under the
    // root EXCEPT a pre-existing meta.json (we write a normalized one ourselves
    // in the manifest, so shipping the raw one would be redundant/inconsistent).
    // Read lazily + yield periodically so a huge docset doesn't block the UI.
    const entries = [];
    let icon = null;
    let bytes = 0;
    const candidates = underRoot.filter((f) => {
        const r = rel(f.path);
        if (!r) return false;                          // the root dir entry itself
        if (/^contents\/meta\.json$/i.test(r)) return false; // re-written by us
        return true;
    });
    const total = candidates.length;
    // Read the bundle files in parallel (bounded) rather than one-at-a-time — a
    // real docset is thousands of small files and the serial read was the bulk of
    // the import time. mapLimit's awaits also keep the UI responsive (no manual
    // setTimeout yields needed). Order is preserved so the entry list is stable.
    let done = 0;
    const read = await mapLimit(candidates, READ_CONCURRENCY, async (f) => {
        const relPath = rel(f.path);
        const data = await f.getBytes();
        onProgress?.({ done: ++done, total, bytes });
        return { relPath, data };
    });
    for (const e of read) {
        bytes += e.data.byteLength;
        entries.push(e);
        // Capture an icon if present at the bundle root (icon.png / icon@2x.png).
        if (/^icon(@2x)?\.png$/i.test(e.relPath) && !icon) icon = { relPath: e.relPath, data: e.data };
    }

    // The finalized index.json / meta.json entry. `path` is the dev-server
    // fallback location; under OPFS/SW serving the id is the key, so this is only
    // a courtesy for the no-SW backend. `schema` is omitted — registry re-detects.
    const meta = {
        id,
        name: derived.name,
        color,
        icon: derived.icon,
        index: derived.index,
        documents: derived.documents,
        path: `docsets/${bundleName}`,
        ...(icon ? { iconFile: icon.relPath } : {}),
    };
    return { meta, entries, icon, stats: { files: total, bytes } };
}

// Convenience for the webkitdirectory fallback: take an <input>'s files and run
// the import collection. (app.js wires the input's change event to this.)
export async function collectFromInput(fileList, opts) {
    return collectFromFiles(filesFromInput(fileList), opts);
}

// Convenience for the FS Access API path: run the picker then collect.
export async function collectFromPicker(opts) {
    const files = await pickDirectory();
    if (!files) return null; // cancelled
    return collectFromFiles(files, opts);
}

// ── Zip import ─────────────────────────────────────────────────────────────────
// Importing a folder means thousands of individual file picks/reads; a single
// zipped .docset is ONE transfer the browser inflates locally — far fewer FS ops
// and much faster to pick. We parse the zip ourselves (no dependency): read the
// central directory for the entry list, then inflate each entry's data lazily
// with the platform DecompressionStream. The output is the SAME normalized
// { path, getBytes } file list the folder pickers produce, so collectFromFiles —
// bundle-root detection, metadata derivation, everything — runs unchanged.

// Inflate raw DEFLATE bytes (zip method 8) via the platform DecompressionStream.
async function inflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Parse a .zip ArrayBuffer into the normalized file list. Reads the End Of
// Central Directory record, walks the central directory for each entry's name +
// method + compressed size + local-header offset, and returns lazy getBytes()
// readers. Supports stored (0) and deflate (8); ignores directory entries and
// (out of scope for docset bundles) zip64.
export function parseZip(buffer) {
    const dv = new DataView(buffer);
    const u8 = new Uint8Array(buffer);
    // Find the EOCD signature (PK\x05\x06) scanning back from the end (the record
    // is 22 bytes + an optional trailing comment up to 64 KB).
    let eocd = -1;
    for (let i = u8.length - 22, min = Math.max(0, u8.length - 22 - 0xffff); i >= min; i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid .zip file (no end-of-central-directory record).');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);   // central directory offset

    const out = [];
    for (let n = 0; n < count; n++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;   // central dir header sig
        const method = dv.getUint16(p + 10, true);
        const compSize = dv.getUint32(p + 20, true);
        const nameLen = dv.getUint16(p + 28, true);
        const extraLen = dv.getUint16(p + 30, true);
        const commentLen = dv.getUint16(p + 32, true);
        const localOffset = dv.getUint32(p + 42, true);
        const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
        p += 46 + nameLen + extraLen + commentLen;
        if (name.endsWith('/')) continue;                  // directory entry
        out.push({
            path: name,
            getBytes: async () => {
                // The local header's name/extra lengths may differ from the
                // central directory's, so re-read them to find the data offset.
                if (dv.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
                const lNameLen = dv.getUint16(localOffset + 26, true);
                const lExtraLen = dv.getUint16(localOffset + 28, true);
                const start = localOffset + 30 + lNameLen + lExtraLen;
                const comp = u8.subarray(start, start + compSize);
                if (method === 0) return comp.slice();         // stored
                if (method === 8) return inflateRaw(comp);     // deflate
                throw new Error(`unsupported zip compression method ${method} for ${name}`);
            },
        });
    }
    return out;
}

// Convenience: import a docset from a picked .zip File. Same return shape as the
// folder collectors.
export async function collectFromZip(file, opts) {
    const files = parseZip(await file.arrayBuffer());
    return collectFromFiles(files, opts);
}
