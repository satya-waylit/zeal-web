// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The docset registry — multi-docset identity and search. Every installed
// docset is ONE docdb file (docdb.mjs: meta + searchIndex + gzipped files);
// identity (name, brand color, icon) comes from the manifest entry, never
// inferred from a symbol's path.
//
// Responsibilities:
//   - load the docsets listed in the manifest app.js reads from OPFS
//     (docsets/index.json — no browser filesystem scan);
//   - open each doc.docdb in sqlite-wasm (deserialized into memory) and
//     register the zealScore UDF (fuzzy.mjs) per connection;
//   - run the fuzzy query per docset and MERGE results across docsets,
//     re-sorted by score, capped at an overall LIMIT;
//   - expose the full symbol set per docset (rail counts / browse) and each
//     docset's files (Docset.readFile) for the reader;
//   - resolve a docset-relative path to a URL (pathToUrl).
//
// Conversion from Dash/ZDash bundles (schema detection, the ZDash view, WAL
// headers, <dash_entry_*> markers) happens once, at install, in
// docset-convert.mjs — the registry only ever sees docdb files, whose
// searchIndex always has a `fragment` column.
//
// ─── Storage-backend seam ──────────────────────────────────────────────────
// Every docset URL is built by ONE function, `resolveUrl(docsetId, relPath)`,
// passed into createRegistry() (default: the Service Worker mount below, which
// serves OPFS). Keep all path→URL construction inside resolveUrl; nothing else
// in this file (or app.js) should build a docset URL.
// ────────────────────────────────────────────────────────────────────────────

import { likeSubsequence } from './search.mjs';
import { openDocDb, DOCDB_FORMAT } from './docdb.mjs';

// The fuzzy search query, over the `searchIndex` schema (columns name/type/path,
// plus `fragment` so the reader can append #anchor). The per-row relevance comes
// from the zealScore UDF; aliasing it to `score` lets `AND score > 0` drop the
// non-matches the UDF rejects. A native `LIKE` subsequence predicate (search.mjs)
// folds in a candidate pre-filter that shrinks the row set before the UDF runs —
// byte-identical results at a fraction of the JS↔WASM boundary cost (SPEC §5;
// proven result-preserving in search.mjs + bench.mjs). Bind order is
// [needle, pattern]: positional `?` bind in SQL-text order — needle in the
// SELECT, pattern in the WHERE.
const FUZZY_SQL =
    `SELECT name, type, path, fragment, zealScore(?, name) AS score
       FROM searchIndex WHERE name LIKE ? ESCAPE '\\' AND score > 0
       ORDER BY score DESC LIMIT 1000`;

// The docset's single file, relative to its id-keyed directory.
export const DOCDB_FILE = 'doc.docdb';

// Overall cap on merged results: each docset's query is capped at 1000, and the
// merged set is capped at the same figure after the cross-docset re-sort.
const MERGED_LIMIT = 1000;

// A docset's brand colour ends up in style attributes (rail, results, reader
// head), and it comes from catalogs and imported bundles: accept only a plain
// hex colour, else a neutral default.
export const DEFAULT_COLOR = '#8b909c';
export function safeColor(c) {
    return /^#[0-9a-f]{3,8}$/i.test(String(c ?? '')) ? c : DEFAULT_COLOR;
}

// One loaded docset: its metadata + open docdb + cached symbol set.
class Docset {
    constructor(meta, doc, allRows) {
        this.id = meta.id;
        this.name = meta.name;
        this.color = safeColor(meta.color);
        this.icon = meta.icon;
        // Catalog docs carry their doc slug and version; one doc can have several
        // versions installed, each its own docset ("Click 8", "Click 7"). Local
        // imports have neither, so their label is just the name.
        this.doc = meta.doc || null;
        this.version = meta.version || null;
        this.label = this.version ? `${this.name} ${this.version}` : this.name;
        this.meta = meta;
        this._doc = doc;               // openDocDb handle
        this._db = doc.db;
        this.rows = allRows;           // [{name,type,path,fragment}] — full set
    }

    // A docset file's bytes (pages, CSS, images), or null when absent.
    readFile(relPath) { return this._doc.readFile(relPath); }

    close() { this._doc.close(); }

    // Run the fuzzy query against this docset; tag each row with its docset.
    search(text) {
        const out = [];
        this._db.exec({
            sql: FUZZY_SQL, bind: [text, likeSubsequence(text)], rowMode: 'object',
            callback: (r) => out.push({
                name: r.name, type: r.type, path: r.path, fragment: r.fragment,
                score: r.score, docset: this,
            }),
        });
        return out;
    }
}

// Split a row/link path into its file part and fragment. Dash paths may embed
// the #fragment in the `path` column itself; an explicit fragment wins.
// Display order: by name, then newest version first within one name.
function byDisplayOrder(a, b) {
    return a.name.localeCompare(b.name)
        || String(b.version ?? '').localeCompare(String(a.version ?? ''), undefined, { numeric: true });
}

export function splitPath(path, fragment) {
    let file = String(path ?? ''), frag = fragment || '';
    const hash = file.indexOf('#');
    if (hash >= 0) { if (!frag) frag = file.slice(hash + 1); file = file.slice(0, hash); }
    return { file, frag };
}

export class Registry {
    constructor(docsets, resolveUrl, ctx = {}) {
        this.docsets = docsets;            // Docset[]
        this._resolveUrl = resolveUrl;     // (docsetId, relPath) -> URL  [seam]
        // The sqlite-wasm module + zealScore fn, retained so docsets can be opened
        // at RUNTIME (import) the same way createRegistry does.
        this._sqlite3 = ctx.sqlite3 || null;
        this._scoreFunction = ctx.scoreFunction || null;
        // "<docsetId>\0<file>" and "<docsetId>\0<file>#<frag>" -> row, for
        // link navigation. The file-only key keeps the FIRST row on that page.
        this._byKey = new Map();
        for (const ds of docsets) this._indexDocset(ds);
    }

    // Index one docset's rows into the path lookup (also re-stamps r.docset).
    _indexDocset(ds) {
        for (const r of ds.rows) {
            r.docset = ds;
            const { file, frag } = splitPath(r.path, r.fragment);
            const fileKey = this._key(ds.id, file);
            if (!this._byKey.has(fileKey)) this._byKey.set(fileKey, r);
            if (frag) {
                const fragKey = this._key(ds.id, `${file}#${frag}`);
                if (!this._byKey.has(fragKey)) this._byKey.set(fragKey, r);
            }
        }
    }

    _dropKeys(id) {
        const prefix = this._key(id, '');
        for (const k of [...this._byKey.keys()]) {
            if (k.startsWith(prefix)) this._byKey.delete(k);
        }
    }

    // Is a docset with this id already loaded?
    hasDocset(id) { return this.docsets.some((d) => d.id === id); }

    // ── Runtime add (import) ───────────────────────────────────
    // Open a just-installed docset's docdb (through the same resolveUrl seam +
    // openDocset used at boot), merge it into the live set, and keep the display
    // order stable (by name, newest version first). The caller has already
    // written the docdb + manifest to OPFS. A same-id docset is replaced
    // (update / re-import).
    async addDocset(meta) {
        if (!this._sqlite3 || !this._scoreFunction) {
            throw new Error('registry was not built with a sqlite context; cannot add docsets at runtime');
        }
        const ds = await openDocset(this._sqlite3, this._scoreFunction, meta, this._resolveUrl);
        if (this.hasDocset(meta.id)) this.removeDocset(meta.id);
        this.docsets.push(ds);
        this.docsets.sort(byDisplayOrder);
        this._indexDocset(ds);
        return ds;
    }

    _key(docsetId, path) { return `${docsetId}\u0000${path}`; }

    // ── Runtime remove (uninstall) ────────────────────────────────────────────
    // Drop a docset from the live set: remove it from `docsets`, purge its path
    // keys (the NUL in `_key(id,'')` keeps "py" from matching "py2"), and close
    // its docdb so the deserialized database is freed. Returns true if removed.
    removeDocset(id) {
        const ds = this.docsets.find((d) => d.id === id);
        if (!ds) return false;
        this.docsets = this.docsets.filter((d) => d.id !== id);
        this._dropKeys(id);
        try { ds.close(); } catch { /* already closed */ }
        return true;
    }

    // Total symbol count across all docsets.
    get totalSymbols() {
        return this.docsets.reduce((n, d) => n + d.rows.length, 0);
    }

    // All rows across all docsets (for empty-query browse).
    allRows() {
        const out = [];
        for (const ds of this.docsets) for (const r of ds.rows) out.push(r);
        return out;
    }

    // Merged fuzzy search: run the query on every docset, concatenate,
    // re-sort by score across docsets, cap at the overall limit. Each row keeps
    // its owning docset — identity is the docset, not a path heuristic.
    search(text) {
        let merged = [];
        for (const ds of this.docsets) merged = merged.concat(ds.search(text));
        merged.sort((a, b) => b.score - a.score);
        if (merged.length > MERGED_LIMIT) merged.length = MERGED_LIMIT;
        return merged;
    }

    // Look up a row for in-content link navigation. `path` may carry its own
    // #fragment; with a fragment, the entry it names wins over the page's first.
    rowByPath(docsetId, path, fragment) {
        const { file, frag } = splitPath(path, fragment);
        return (frag && this._byKey.get(this._key(docsetId, `${file}#${frag}`)))
            || this._byKey.get(this._key(docsetId, file));
    }

    // URL for a docset page (+ optional #fragment), through the storage seam.
    // `theme` is carried as a query param. docdb files are keyed relative to the
    // docset root (meta.documents is ''), so no leading '/' is added.
    pathToUrl(docset, path, fragment, theme) {
        const { file, frag } = splitPath(path, fragment);
        const docs = String(docset.meta.documents || '').replace(/\/+$/, '');
        const rel = docs ? `${docs}/${file}` : file.replace(/^\/+/, '');
        let url = this._resolveUrl(docset.id, rel);
        const sep = url.includes('?') ? '&' : '?';
        if (theme) url += `${sep}theme=${encodeURIComponent(theme)}`;
        if (frag) url += `#${frag}`;
        return url;
    }
}

// ── The storage seam ──────────────────────────────────────────────────────────
// resolveUrl(docsetId, relPath) is the single place a docset file URL is built.
// It returns Service-Worker URLs under the /zeal-docset/<id>/<relPath> mount;
// sw.js serves those bytes from OPFS docsets/<id>/<relPath>.
function swResolveUrl() {
    return (docsetId, relPath) =>
        `/zeal-docset/${encodeURIComponent(docsetId)}/${relPath}`;
}

// The full symbol set the registry reads from each docdb.
const SYMBOLS_SQL = 'SELECT name, type, path, fragment FROM searchIndex';

// Throw unless an opened docdb is one the registry can load and search: a
// format this build reads, a searchIndex whose b-tree is intact and that the
// symbol query reads, and FUZZY_SQL compiling against it. Needs zealScore
// registered. Cheap: one row, one statement prepare, a structural check of the
// searchIndex table only (not the much larger files table).
function assertLoadable(doc) {
    if (!(doc.format <= DOCDB_FORMAT)) {
        throw new Error(`docset format ${doc.format} is newer than this app supports (${DOCDB_FORMAT}); update the app`);
    }
    const check = [];
    doc.db.exec({ sql: 'PRAGMA quick_check(searchIndex)', rowMode: 'array', callback: (r) => check.push(r[0]) });
    if (check.join() !== 'ok') throw new Error(`docset search index is corrupt: ${check.slice(0, 3).join('; ')}`);
    doc.db.exec({ sql: `${SYMBOLS_SQL} LIMIT 1` });
    doc.db.prepare(FUZZY_SQL).finalize();
}

// Validate docdb bytes BEFORE they replace anything in storage, with the same
// checks openDocset applies at load. Throws on anything the registry would
// reject.
export function validateDocDb(sqlite3, bytes) {
    const doc = openDocDb(sqlite3, bytes);
    try {
        doc.db.createFunction('zealScore', () => 0, { arity: 2, deterministic: true });
        assertLoadable(doc);
    } finally { doc.close(); }
}

// Open one docset's docdb: fetch the bytes through the seam, deserialize,
// register zealScore, check it is loadable (assertLoadable), and read the full
// symbol set.
async function openDocset(sqlite3, scoreFunction, m, resolveUrl) {
    const res = await fetch(resolveUrl(m.id, DOCDB_FILE));
    if (!res.ok) throw new Error(`docset file missing (HTTP ${res.status})`);
    const doc = openDocDb(sqlite3, new Uint8Array(await res.arrayBuffer()));
    try {
        doc.db.createFunction('zealScore', (_c, n, name) => scoreFunction(n, name), { arity: 2, deterministic: true });
        assertLoadable(doc);
        const rows = [];
        doc.db.exec({
            sql: SYMBOLS_SQL,
            rowMode: 'object',
            callback: (r) => rows.push({ name: r.name, type: r.type, path: r.path, fragment: r.fragment }),
        });
        return new Docset({ ...m, documents: '' }, doc, rows);
    } catch (e) { doc.close(); throw e; }
}

// Load every docset in `opts.manifest` (the parsed docsets/index.json list from
// OPFS; empty when there is none). `opts.resolveUrl` overrides the storage seam.
// Docsets that fail to load are skipped and recorded in registry.loadErrors so
// one bad file doesn't break the app.
export async function createRegistry(sqlite3, scoreFunction, opts = {}) {
    const manifest = opts.manifest || [];
    const resolveUrl = opts.resolveUrl || swResolveUrl();

    const docsets = [];
    const loadErrors = [];   // [{ id, name, error }] — surfaced as UI, not just logged
    for (const m of manifest) {
        try {
            docsets.push(await openDocset(sqlite3, scoreFunction, m, resolveUrl));
        } catch (e) {
            console.error(`Failed to load docset ${m.id}:`, e);
            loadErrors.push({ id: m.id, name: m.name, error: e });
        }
    }
    docsets.sort(byDisplayOrder);
    const registry = new Registry(docsets, resolveUrl, { sqlite3, scoreFunction });
    registry.loadErrors = loadErrors;
    return registry;
}
