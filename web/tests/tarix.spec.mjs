// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Tarix partial-extract, end to end in a real browser (SPEC §9.2, extractor.cpp
// installTarixDocset). A feed declares `tarix: true`; the app downloads the .tgz +
// its .tarix index, VERIFIES the index against the archive (web/tarix.mjs over
// sqlite-wasm), stores ONLY the metadata + the retained compressed archive, and
// then serves documents on demand straight from that archive. This proves the
// whole browser path the node unit tests (tarix.test.mjs) can't: sqlite-wasm index
// deserialize, OPFS random-access reads, and the reader rendering a page that was
// never extracted to OPFS.
//
// Hermetic: the feed/archive/index hosts are stubbed with page.route (no network).

import { test, expect } from '@playwright/test';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { bootApp, search, results } from './helpers.mjs';
import { buildTarixFixture } from './fixtures/make-tarix-fixture.mjs';

const FEED_URL = 'https://feeds.test/Tarix.json';
const ARCHIVE_URL = 'https://archive.test/Tarix.tgz';
const INDEX_URL = `${ARCHIVE_URL}.tarix`;
const SYMBOL = 'zealTarixWidget';

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>zeal-tarix</string>
  <key>CFBundleName</key><string>Tarix Docs</string>
  <key>DashDocSetFamily</key><string>dash</string>
  <key>isDashDocset</key><true/>
</dict></plist>`;

const PAGE_HTML = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head>
<body><h1>${SYMBOL}</h1>
<p>Served on demand from the tarix archive — this file was never extracted to OPFS.</p>
<script>parent.postMessage({source:'zeal-frame',kind:'ready'},'*');</script>
</body></html>`;

// A real dash-schema docSet.dsidx (searchIndex table) carrying SYMBOL. path is
// Documents-relative, matching what the reader resolves (docRelPath).
function buildDsidx() {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE searchIndex(id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);');
    const ins = db.prepare('INSERT INTO searchIndex(name, type, path, fragment) VALUES (?,?,?,?)');
    db.exec('BEGIN');
    ins.run(SYMBOL, 'Class', 'widget.html', null);
    ins.run(`${SYMBOL}.render`, 'Method', 'widget.html', null);
    db.exec('COMMIT');
    db.exec('CREATE INDEX idx_name ON searchIndex (name COLLATE NOCASE);');
    const bytes = db.serialize();
    db.close();
    return bytes;
}

// Build the tarix fixture once for the suite.
let TGZ, INDEX_GZ;
test.beforeAll(async () => {
    const enc = new TextEncoder();
    const fx = await buildTarixFixture([
        { path: 'Contents/Info.plist', data: INFO_PLIST },
        { path: 'Contents/Resources/docSet.dsidx', data: buildDsidx() },
        { path: 'Contents/Resources/Documents/widget.html', data: PAGE_HTML },
    ], { docsetName: 'Tarix Docs' });
    TGZ = Buffer.from(fx.tgz);
    INDEX_GZ = gzipSync(Buffer.from(fx.indexDb)); // the .tarix download is gzip of the db
    void enc;
});

async function stubFeed(page) {
    const cors = { 'access-control-allow-origin': '*' };
    await page.route(FEED_URL, (route) => route.fulfill({
        status: 200, headers: { 'content-type': 'application/json', ...cors },
        body: JSON.stringify({ name: 'Tarix Docs', versions: ['1.0'], urls: [ARCHIVE_URL], tarix: true }),
    }));
    await page.route(INDEX_URL, (route) => route.fulfill({
        status: 200, headers: { 'content-type': 'application/gzip', ...cors }, body: INDEX_GZ,
    }));
    await page.route(ARCHIVE_URL, (route) => route.fulfill({
        status: 200, headers: { 'content-type': 'application/gzip', ...cors }, body: TGZ,
    }));
}

test('installs a tarix docset and serves a page from the archive (no extraction)', async ({ page }) => {
    await stubFeed(page);
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);

    await page.locator('#getDocsets').click();
    await page.locator('#catUrl').fill(FEED_URL);
    await page.locator('#catalog [data-act="add-url"]').click();

    // The tarix install path completes (distinct success toast mentions "tarix").
    await expect(page.locator('#toast')).toContainText(/Imported Tarix Docs — tarix/, { timeout: 25_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(4);
    await expect(page.locator('#docsetList')).toContainText('Tarix Docs');

    await page.locator('#catalog button[data-close]').click();
    await expect(page.locator('#catalog')).toBeHidden();

    // Search finds the symbol from the (extracted) dsidx…
    await search(page, SYMBOL);
    await expect(results(page).first()).toContainText(SYMBOL);

    // …and opening it renders the page, which is served on demand FROM the archive.
    await results(page).first().click();
    const frame = page.frameLocator('.reader-frame');
    await expect(frame.locator('h1')).toContainText(SYMBOL);
    await expect(frame.locator('body')).toContainText('never extracted to OPFS');

    // Storage proof: the archive + index are in OPFS, but the Documents page is NOT
    // a plain file — it lives only inside the retained .tgz (the partial-extract win).
    const probe = await page.evaluate(async (feedUrl) => {
        const root = await navigator.storage.getDirectory();
        const exists = async (relPath) => {
            const parts = relPath.split('/');
            let dir = root;
            try {
                for (let i = 0; i < parts.length - 1; i++) dir = await dir.getDirectoryHandle(parts[i]);
                await dir.getFileHandle(parts[parts.length - 1]);
                return true;
            } catch { return false; }
        };
        const list = JSON.parse(await (await (await (await root.getDirectoryHandle('docsets'))
            .getFileHandle('index.json')).getFile()).text()).docsets;
        const m = list.find((d) => d.feed_url === feedUrl);
        return {
            id: m && m.id,
            tarixFlag: !!(m && m.tarix),
            archive: await exists(`docsets/${m.id}/tarix.tgz`),
            index: await exists(`docsets/${m.id}/tarixIndex.db`),
            dsidx: await exists(`docsets/${m.id}/Contents/Resources/docSet.dsidx`),
            doc: await exists(`docsets/${m.id}/Contents/Resources/Documents/widget.html`),
        };
    }, FEED_URL);

    expect(probe.tarixFlag).toBe(true);
    expect(probe.archive).toBe(true);
    expect(probe.index).toBe(true);
    expect(probe.dsidx).toBe(true);      // extracted: the registry searches it
    expect(probe.doc).toBe(false);       // NOT extracted: served from the archive
});

test('a tarix docset survives a reload (reopens archive from OPFS)', async ({ page }) => {
    await stubFeed(page);
    await bootApp(page);
    await page.locator('#getDocsets').click();
    await page.locator('#catUrl').fill(FEED_URL);
    await page.locator('#catalog [data-act="add-url"]').click();
    await expect(page.locator('#toast')).toContainText(/Imported Tarix Docs — tarix/, { timeout: 25_000 });

    await page.reload();
    await bootApp(page);
    await expect(page.locator('#docsetList')).toContainText('Tarix Docs');

    // Read works after reload — getTarix re-opens the archive + index from OPFS.
    await search(page, SYMBOL);
    await results(page).first().click();
    await expect(page.frameLocator('.reader-frame').locator('h1')).toContainText(SYMBOL);
});
