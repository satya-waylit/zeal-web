// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The docs catalog: the catalog.json the pipeline publishes next to its docdb
// files, shaped
//
//   { format: 1, generated, docs: [{ doc, name, color, icon,
//       versions: [{ id, version, release, url, size, sha256, published, docdbFormat }] }] }
//
// with versions newest first and each `url` relative to catalog.json. This
// module loads it, turns it into the add-docs dialog's rows (one per doc, one
// chip per version), and downloads a version with its sha256 checked. No DOM.

import { DOCDB_FORMAT } from './docdb.mjs';

const CATALOG_FORMAT = 1;

// Fetch and parse catalog.json. Throws on an empty url, a non-OK response, bad
// JSON or an unexpected shape. Each version's `url` comes back absolute
// (resolved against the catalog's own url); the response itself isn't mutated.
export async function loadCatalog(url, fetchImpl = globalThis.fetch) {
    if (!url) throw new Error('no docs catalog configured');
    const res = await fetchImpl(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`docs catalog: HTTP ${res.status}`);
    let data;
    try { data = await res.json(); } catch { throw new Error('docs catalog is not valid JSON'); }
    if (!data || data.format !== CATALOG_FORMAT || !Array.isArray(data.docs)) {
        throw new Error('docs catalog has an unsupported shape');
    }
    const base = new URL(url, globalThis.location?.href).href;
    return {
        ...data,
        docs: data.docs.map((d) => ({
            ...d,
            versions: (d.versions || []).map((v) => ({ ...v, url: new URL(v.url, base).href })),
        })),
    };
}

// Dialog rows: one per catalog doc, one chip per version this build can read
// (docdbFormat <= DOCDB_FORMAT). A chip is `off` when that version isn't
// installed, `on` when the installed copy is the catalog's file (same sha256),
// and `update` when it is installed but the catalog has a different build.
// Every published build gets a new file and sha, so release bumps and format
// bumps both read as an update. Docs with no readable version are left out.
export function catalogRows(catalog, installedMetas = []) {
    const byId = new Map(installedMetas.map((m) => [m.id, m]));
    const rows = [];
    for (const d of catalog?.docs || []) {
        const chips = (d.versions || [])
            .filter((v) => (v.docdbFormat ?? 1) <= DOCDB_FORMAT)
            .map((v) => {
                const have = byId.get(v.id);
                const state = !have ? 'off' : have.sha256 === v.sha256 ? 'on' : 'update';
                return { id: v.id, version: v.version, state, size: v.size, entry: v };
            });
        if (chips.length) rows.push({ doc: d.doc, name: d.name, color: d.color, icon: d.icon, chips });
    }
    return rows;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// Download one catalog version and check its sha256 before handing the bytes
// back. Throws on a non-OK response or a mismatch, so nothing unverified ever
// reaches storage.
export async function downloadVersion(entry, fetchImpl = globalThis.fetch) {
    const res = await fetchImpl(entry.url);
    if (!res.ok) throw new Error(`download ${entry.id || entry.url}: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const got = hex(await crypto.subtle.digest('SHA-256', bytes));
    if (got !== String(entry.sha256).toLowerCase()) {
        throw new Error(`download ${entry.id || entry.url}: sha256 mismatch`);
    }
    return bytes;
}
