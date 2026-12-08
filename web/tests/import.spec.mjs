// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// FS-import (SPEC §9.1), the headline integration flow: drop a zipped .docset in,
// and it travels the WHOLE pipeline — parseZip → collectFromFiles (bundle-root
// detection, Info.plist identity) → docdb conversion → one OPFS file → live
// registry merge → rail + search update → reader render — with no reload.
//
// The fixture (web/tests/fixtures/Fixture.docset.zip) is built by
// make-fixture-docset.mjs and carries the distinctive symbol `zealFixtureWidget`,
// absent from the shipped docsets, so we can prove the NEW docset entered search.
// Generate it once before running: `node web/tests/fixtures/make-fixture-docset.mjs`.

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { bootApp, search, results } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures', 'Fixture.docset.zip');

test.beforeEach(async () => {
    test.skip(!existsSync(FIXTURE),
        'Fixture missing — run: node web/tests/fixtures/make-fixture-docset.mjs');
});

// The OPFS entries under docsets/<id>/ for the docset named `name`, plus its id.
async function opfsLayout(page, name) {
    return page.evaluate(async (want) => {
        const root = await navigator.storage.getDirectory();
        const docsets = await root.getDirectoryHandle('docsets');
        const manifest = JSON.parse(await (await (await docsets.getFileHandle('index.json')).getFile()).text());
        const meta = manifest.docsets.find((m) => m.name === want);
        const dir = await docsets.getDirectoryHandle(meta.id);
        const names = [];
        for await (const [n] of dir.entries()) names.push(n);
        return { meta, names: names.sort() };
    }, name);
}

test('importing a zipped .docset adds it live and makes its symbols searchable', async ({ page }) => {
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);

    // The hidden zip <input> is the fallback picker app.js wires unconditionally;
    // setting files on it drives the same runImport() the OS picker would.
    await page.setInputFiles('#docsetZip', FIXTURE);

    // Success toast confirms the import completed.
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    // The new docset appears in the rail (identity came from Info.plist CFBundleName).
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(1);
    await expect(page.locator('#docsetList')).toContainText('Fixture Docs');

    // dbstat now reports 1 docset.
    await expect(page.locator('#dbstat')).toContainText(/· 1 docset ·/);

    // Stored as ONE docdb file — no exploded bundle tree.
    const { meta, names } = await opfsLayout(page, 'Fixture Docs');
    expect(meta.docdb).toBe(1);
    expect(names).toEqual(['doc.docdb']);
    expect(names).not.toContain('Contents');

    // The distinctive imported symbol is now searchable (registry merged it live).
    await search(page, 'zealFixtureWidget');
    await expect(results(page).first()).toBeVisible();
    await expect(results(page).first().locator('.name')).toContainText(/zealFixtureWidget/i);
    await expect(results(page).first().locator('.sub')).toContainText('Fixture Docs');
});

test('an imported docset renders its page from the docdb', async ({ page }) => {
    await bootApp(page);
    await page.setInputFiles('#docsetZip', FIXTURE);
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    await search(page, 'zealFixtureWidget');
    await results(page).first().click();

    // The reader reads the page out of the docdb and renders it into the frame.
    await expect(page.locator('.reader-frame')).toBeVisible();
    await expect(page.frameLocator('.reader-frame').locator('h1')).toContainText('zealFixtureWidget');
    await expect(page.frameLocator('.reader-frame').locator('body'))
        .toContainText('An imported fixture symbol.');

    // And it still reads after a reload (served from OPFS, not memory).
    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await search(page, 'zealFixtureWidget');
    await results(page).first().click();
    await expect(page.frameLocator('.reader-frame').locator('h1')).toContainText('zealFixtureWidget');
});

test('a non-docset zip is rejected with a clear error', async ({ page }) => {
    await bootApp(page);
    // A .zip with no Contents/Resources/docSet.dsidx must be refused by
    // collectFromFiles → findBundleRoot (surfaced as an error toast), not imported.
    // A valid-but-empty zip (EOCD with zero entries) parses but has no bundle root.
    await page.setInputFiles('#docsetZip', {
        name: 'not-a-docset.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18)), // empty EOCD, zero entries
    });
    await expect(page.locator('#toast.err')).toBeVisible({ timeout: 15_000 });
    // Nothing was installed.
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);
});
