// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Shared helpers for the integration specs.

import { expect } from '@playwright/test';

// Boot the app and wait until it is fully ready: the registry is built from
// whatever OPFS holds (nothing, on a fresh profile) and the search field is
// enabled. Returns the dbstat text (e.g. "5,231 symbols · 3 docsets · offline").
export async function bootApp(page) {
    await page.goto('/');
    // #q is disabled in index.html and only enabled once main() finishes building
    // the registry — the single best "app is live" signal.
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    const dbstat = (await page.locator('#dbstat').textContent())?.trim() || '';
    return dbstat;
}

// Type a query into the search field and wait for the results meta to settle into
// a "<n> hits" readout (the app re-runs the query on a rAF after each input).
export async function search(page, text) {
    const q = page.locator('#q');
    await q.fill(text);
    await expect(page.locator('#meta')).toContainText(/hit|nothing here/, { timeout: 10_000 });
}

// The visible result rows.
export const results = (page) => page.locator('#results .result');

// The app starts empty, so specs that need docs install the generated fixture
// docdbs (web/tests/fixtures/docdb/<id>.docdb, built by make-bundles.mjs) straight
// into OPFS — the same layout opfs.installDocDb writes: docsets/<id>/doc.docdb
// plus the docsets/index.json manifest. Then reload so the app boots over them.
// Returns the dbstat text after the reload.
export async function installFixtures(page, ids = ['bash', 'lua', 'redis']) {
    await bootApp(page);
    await page.evaluate(async (want) => {
        const index = await (await fetch('/tests/fixtures/docdb/index.json')).json();
        const root = await navigator.storage.getDirectory();
        const docsets = await root.getDirectoryHandle('docsets', { create: true });
        const write = async (dir, name, data) => {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(data);
            await w.close();
        };
        const list = [];
        for (const id of want) {
            const meta = index.docsets.find((m) => m.id === id);
            if (!meta) throw new Error(`no fixture docdb for ${id}`);
            const res = await fetch(`/tests/fixtures/docdb/${id}.docdb`);
            if (!res.ok) throw new Error(`fixture ${id}.docdb: HTTP ${res.status}`);
            const dir = await docsets.getDirectoryHandle(id, { create: true });
            await write(dir, 'doc.docdb', await res.arrayBuffer());
            list.push(meta);
        }
        await write(docsets, 'index.json', JSON.stringify({ docsets: list }, null, 2));
    }, ids);
    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    return (await page.locator('#dbstat').textContent())?.trim() || '';
}
