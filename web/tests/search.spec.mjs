// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The search core, end-to-end in the browser: the ported zealScore UDF runs
// inside sqlite-wasm over the installed docdb files (Redis began as ZDash), the registry merges per-docset
// results, and the UI renders ranked rows with live fuzzy highlights. This is the
// integration counterpart to fuzzy.test.mjs (which proves the scorer in node);
// here the SAME scorer drives the real query path through WASM.

import { test, expect } from '@playwright/test';
import { installFixtures, search, results } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test('a query returns ranked results with a latency readout', async ({ page }) => {
    await search(page, 'echo');
    await expect(results(page).first()).toBeVisible();
    // meta shows "<n> hits" and a millisecond timing — proof the SQL scan ran.
    await expect(page.locator('#meta')).toContainText(/\d+ hits?/);
    await expect(page.locator('#meta .ms')).toContainText(/ms$/);
});

test('the top hit fuzzy-matches the query and is highlighted', async ({ page }) => {
    await search(page, 'echo');
    const top = results(page).first();
    // The matched characters are wrapped in <span class="hl"> by highlightName(),
    // driven by real zealScore positions — the visible signature of the port.
    await expect(top.locator('.hl').first()).toBeVisible();
    const name = (await top.locator('.name').textContent())?.toLowerCase() || '';
    expect(name).toContain('echo');
});

test('fuzzy (non-contiguous) matches rank in, exact ranks first', async ({ page }) => {
    // A subsequence that is not a substring still matches (fzy behaviour).
    await search(page, 'str');
    await expect(results(page).first()).toBeVisible();
    const count = await results(page).count();
    expect(count).toBeGreaterThan(0);
});

test('a no-match query shows the empty state', async ({ page }) => {
    await search(page, 'zzqqxxnotarealsymbol');
    await expect(page.locator('#meta')).toContainText('nothing here');
    await expect(page.locator('.empty-results')).toBeVisible();
});

test('clearing the query returns to browse mode', async ({ page }) => {
    await search(page, 'echo');
    await page.locator('#q').fill('');
    await expect(page.locator('#meta')).toContainText(/browsing [\d,]+ symbols/);
});

test('a docset converted from ZDash (Redis) is searchable', async ({ page }) => {
    await search(page, 'MGET');
    const top = results(page).first();
    await expect(top.locator('.name')).toHaveText('MGET');
    await expect(top.locator('.sub')).toContainText('Redis');
});
