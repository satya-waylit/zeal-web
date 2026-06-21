// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// FS-import (SPEC §9.1), the headline integration flow: drop a zipped .docset in,
// and it travels the WHOLE pipeline — parseZip → collectFromFiles (bundle-root
// detection, Info.plist identity) → docpack blob store → OPFS write → live
// registry merge → rail + search update → packed-reader render — with no reload.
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

test('importing a zipped .docset adds it live and makes its symbols searchable', async ({ page }) => {
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);

    // The hidden zip <input> is the fallback picker app.js wires unconditionally;
    // setting files on it drives the same runImport() the OS picker would.
    await page.setInputFiles('#docsetZip', FIXTURE);

    // Success toast confirms the import completed.
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    // The new docset appears in the rail (identity came from Info.plist CFBundleName).
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(4);
    await expect(page.locator('#docsetList')).toContainText('Fixture Docs');

    // dbstat now reports 4 docsets.
    await expect(page.locator('#dbstat')).toContainText(/· 4 docsets ·/);

    // The distinctive imported symbol is now searchable (registry merged it live).
    await search(page, 'zealFixtureWidget');
    await expect(results(page).first()).toBeVisible();
    await expect(results(page).first().locator('.name')).toContainText(/zealFixtureWidget/i);
    await expect(results(page).first().locator('.sub')).toContainText('Fixture Docs');
});

test('an imported (packed) docset renders its page from the SQLite pack', async ({ page }) => {
    await bootApp(page);
    await page.setInputFiles('#docsetZip', FIXTURE);
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    await search(page, 'zealFixtureWidget');
    await results(page).first().click();

    // The reader reads the page straight from the docpack blob store (no SW round
    // trip for packed docsets) and renders it into the sandboxed frame.
    await expect(page.locator('.reader-frame')).toBeVisible();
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
    // The docset count is unchanged.
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
});
