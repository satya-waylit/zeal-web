// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Convert a DevDocs scraper output directory (meta.json, index.json, db.json)
// into a single-file docdb. Pages become complete HTML documents that link a
// relative `_zeal/doc.css`; DevDocs' own `._attribution` block stays in the page.
// An optional Sphinx `objects.inv` in the same directory adds its API objects to the index.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildDocDb } from '../web/docdb.mjs';
import { parseInventory, inventoryEntries } from './sphinx-inventory.mjs';

const DOC_CSS_PATH = '_zeal/doc.css';
const enc = (s) => new TextEncoder().encode(s);
// Rewrite a same-doc relative target only when it resolves (against the page's
// directory) to a db.json page key; everything else is left unchanged.
export function rewriteHref(href, pagePath, keys) {
    if (!href || href.startsWith('#') || href.startsWith('/') || href.startsWith('?')) return href;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) return href; // scheme
    const m = /^([^?#]*)(.*)$/.exec(href);
    const [, target, rest] = m;
    if (!target) return href;
    const dir = pagePath.split('/').slice(0, -1);
    const parts = [...dir];
    for (const seg of target.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg !== '.') parts.push(seg);
    }
    return keys.has(parts.join('/')) ? `${target}.html${rest}` : href;
}

export function rewriteLinks(html, pagePath, keys) {
    return html.replace(/(<a\b[^>]*?\shref=)(["'])(.*?)\2/gi, (_m, pre, q, v) => `${pre}${q}${rewriteHref(v, pagePath, keys)}${q}`);
}

const cssHref = (pagePath) => `${'../'.repeat(pagePath.split('/').length - 1)}${DOC_CSS_PATH}`;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function wrapPage(pagePath, title, partial, keys) {
    return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${esc(title)}</title>`
        + `<meta name="viewport" content="width=device-width, initial-scale=1">`
        + `<link rel="stylesheet" href="${cssHref(pagePath)}"></head>`
        + `<body><main class="_zeal-doc">${rewriteLinks(partial, pagePath, keys)}</main></body></html>`;
}

export async function devdocsToDocDb(sqlite3, dir, { doc, version, color, icon, devdocsCommit } = {}) {
    const json = async (f) => JSON.parse(await readFile(`${dir}/${f}`, 'utf8'));
    const [dm, index, db] = await Promise.all([json('meta.json'), json('index.json'), json('db.json')]);
    const slug = doc || dm.slug;
    const ver = version ?? dm.release ?? '';

    const keys = new Set(Object.keys(db));
    const files = [];
    for (const [pagePath, partial] of Object.entries(db)) {
        files.push({ path: `${pagePath}.html`, data: enc(wrapPage(pagePath, dm.name, partial, keys)) });
    }
    files.push({ path: DOC_CSS_PATH, data: await readFile(fileURLToPath(new URL('../web/doc.css', import.meta.url))) });

    const entries = index.entries.map((e) => {
        const h = e.path.indexOf('#');
        const p = h < 0 ? e.path : e.path.slice(0, h);
        return { name: e.name, type: e.type, path: `${p}.html`, fragment: h < 0 ? null : e.path.slice(h + 1) };
    });
    let inventory;
    const invBytes = await readFile(`${dir}/objects.inv`).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
    if (invBytes) {
        const inv = parseInventory(invBytes);
        const seen = new Set(entries.map((e) => `${e.name}\0${e.path}\0${e.fragment}`));
        for (const e of inventoryEntries(inv.items, new Map(Object.entries(db)))) {
            const row = { ...e, path: `${e.path}.html` };
            const key = `${row.name}\0${row.path}\0${row.fragment}`;
            // Same object at the same place: DevDocs' entry (and its type) wins.
            if (seen.has(key) || seen.has(`${row.name}\0${row.path}\0null`)) continue;
            seen.add(key);
            entries.push(row);
        }
        inventory = `objects.inv ${inv.version}`;
    }

    const firstAttr = Object.values(db).map((h) => /class="_attribution-p">([\s\S]*?)<\/p>/.exec(h)?.[1]).find(Boolean);
    const meta = {
        id: `${slug}@${ver}`, name: dm.name, source: 'devdocs', version: ver,
        release: dm.release, color, icon, documents: '',
        links: dm.links ? JSON.stringify(dm.links) : undefined,
        attribution: firstAttr ? firstAttr.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&copy;/g, '©').trim() : undefined,
        inventory, devdocs_commit: devdocsCommit, built_at: new Date().toISOString(),
    };
    for (const k of Object.keys(meta)) if (meta[k] == null) delete meta[k];
    return { bytes: await buildDocDb(sqlite3, { meta, entries, files }), meta };
}
