// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Catalog + lifecycle (SPEC §9.2): download a docset from a feed and manage
// installed ones (update / remove). The feed + archive hosts are stubbed with
// page.route so the test is hermetic (no kapeli.com), but the WHOLE app path runs
// for real: feeds.mjs parses the feed, downloads + gunzips + untars the .tgz, then
// the SAME import pipeline FS-import uses (collectFromFiles → docpack → OPFS →
// live registry) installs it. The fixture (Feed.docset.tgz, built by
// make-fixture-docset.mjs) carries the distinctive symbol `zealFeedWidget`.

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { bootApp, search, results } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TGZ = join(here, 'fixtures', 'Feed.docset.tgz');

const FEED_URL = 'https://feeds.test/Feed.xml';
const ARCHIVE_URL = 'https://archive.test/Feed.tgz';
const FEED_XML =
    `<entry><name>Feed Docs</name><version>1.0</version><url>${ARCHIVE_URL}</url></entry>`;

// Stub the feed (XML) + archive (.tgz bytes) with permissive CORS so the app's
// cross-origin fetch is allowed without a proxy.
async function stubFeed(page) {
    await page.route(FEED_URL, (route) => route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/xml', 'access-control-allow-origin': '*' },
        body: FEED_XML,
    }));
    await page.route(ARCHIVE_URL, (route) => route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/gzip', 'access-control-allow-origin': '*' },
        body: readFileSync(TGZ),
    }));
}

test.beforeEach(async () => {
    test.skip(!existsSync(TGZ),
        'Feed fixture missing — run: node web/tests/fixtures/make-fixture-docset.mjs');
});

test('the catalog dialog opens and lists available docsets', async ({ page }) => {
    await bootApp(page);
    await expect(page.locator('#catalog')).toBeHidden();
    await page.locator('#getDocsets').click();
    await expect(page.locator('#catalog')).toBeVisible();
    // Entries come from catalog.json.
    await expect(page.locator('#catalogBody')).toContainText('Python 3');
    await expect(page.locator('#catalogBody')).toContainText('Browse catalog');
    // The seeded docsets show under "Installed".
    await expect(page.locator('#catalogBody')).toContainText('Bash');
    // Close (the header button; the backdrop also closes but sits behind the card).
    await page.locator('#catalog button[data-close]').click();
    await expect(page.locator('#catalog')).toBeHidden();
});

test('installing from a feed URL downloads, extracts, and adds it live', async ({ page }) => {
    await stubFeed(page);
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);

    await page.locator('#getDocsets').click();
    await page.locator('#catUrl').fill(FEED_URL);
    await page.locator('#catalog [data-act="add-url"]').click();

    // Whole feed → extract → install path completes.
    await expect(page.locator('#toast')).toContainText(/Imported Feed Docs/, { timeout: 25_000 });

    // Identity came from the bundle's Info.plist (CFBundleName "Feed Docs").
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(4);
    await expect(page.locator('#docsetList')).toContainText('Feed Docs');
    await expect(page.locator('#dbstat')).toContainText(/· 4 docsets ·/);

    // The downloaded docset's distinctive symbol is searchable (registry merged it).
    await search(page, 'zealFeedWidget');
    await expect(results(page).first().locator('.name')).toContainText(/zealFeedWidget/i);
    await expect(results(page).first().locator('.sub')).toContainText('Feed Docs');
});

test('removing an installed docset deletes it from the rail and search', async ({ page }) => {
    await stubFeed(page);
    await bootApp(page);

    // Install first (via the catalog), then remove it.
    await page.locator('#getDocsets').click();
    await page.locator('#catUrl').fill(FEED_URL);
    await page.locator('#catalog [data-act="add-url"]').click();
    await expect(page.locator('#toast')).toContainText(/Imported Feed Docs/, { timeout: 25_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(4);

    // Two-click confirm on the Remove button (no native dialog).
    const removeBtn = page.locator('#catalog [data-act="remove"][data-name="Feed Docs"]');
    await removeBtn.click();                       // arms: "Confirm"
    await expect(removeBtn).toHaveText(/Confirm/);
    await removeBtn.click();                       // confirms

    await expect(page.locator('#toast')).toContainText(/Removed Feed Docs/, { timeout: 15_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
    await expect(page.locator('#docsetList')).not.toContainText('Feed Docs');

    // Its symbol is gone from search too (registry dropped it).
    await search(page, 'zealFeedWidget');
    await expect(page.locator('#meta')).toContainText(/nothing here|0 hit/);
});
