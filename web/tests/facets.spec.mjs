// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Docset + type facet filters in the rail (the registry's cross-docset merge,
// filtered down in the UI).

import { test, expect } from '@playwright/test';
import { bootApp, search } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await bootApp(page); });

test('clicking a docset facet filters browse results to that docset', async ({ page }) => {
    const bash = page.locator('#docsetList .rail-item', { hasText: 'Bash' });
    await bash.click();
    await expect(bash).toHaveAttribute('aria-pressed', 'true');
    // Every visible row's subtitle names the active docset.
    const subs = page.locator('#results .result .sub');
    await expect(subs.first()).toBeVisible();
    const count = await subs.count();
    for (let i = 0; i < Math.min(count, 20); i++) {
        await expect(subs.nth(i)).toContainText('Bash');
    }
});

test('a docset facet narrows a search and the meta shows "shown"', async ({ page }) => {
    await search(page, 'e');
    await page.locator('#docsetList .rail-item', { hasText: 'Redis' }).click();
    // Faceted search meta reads "<raw> hits · <n> shown".
    await expect(page.locator('#meta')).toContainText(/hits? · \d+ shown/);
});

test('toggling a facet off restores the full set', async ({ page }) => {
    const lua = page.locator('#docsetList .rail-item', { hasText: 'Lua' });
    await lua.click();
    await expect(lua).toHaveAttribute('aria-pressed', 'true');
    await lua.click();
    await expect(lua).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#meta')).toContainText(/browsing [\d,]+ symbols/);
});

test('clicking a type facet filters by type', async ({ page }) => {
    const firstType = page.locator('#typeList .rail-item').first();
    const typeName = (await firstType.locator('.label').textContent())?.trim() || '';
    await firstType.click();
    await expect(firstType).toHaveAttribute('aria-pressed', 'true');
    const types = page.locator('#results .result .sub b');
    await expect(types.first()).toBeVisible();
    await expect(types.first()).toHaveText(typeName);
});
