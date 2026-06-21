// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The reading pane (Service-Worker-served HTML into a sandboxed srcdoc frame —
// Zeal's local-HTTP-server analogue) and theme persistence.

import { test, expect } from '@playwright/test';
import { bootApp, search, results } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await bootApp(page); });

test('selecting a result renders the docset page in the reader frame', async ({ page }) => {
    await search(page, 'echo');
    await results(page).first().click();

    const frame = page.locator('.reader-frame');
    await expect(frame).toBeVisible();
    // The reader head labels the docset + symbol.
    await expect(page.locator('.reader-head .rh-name')).toHaveText(/.+/);

    // The page HTML was fetched (through the SW from OPFS) and inlined into srcdoc.
    await expect.poll(async () => (await frame.getAttribute('srcdoc'))?.length || 0,
        { timeout: 10_000 }).toBeGreaterThan(50);

    // The frame's body actually rendered content (CDP can read the sandboxed frame).
    await expect(page.frameLocator('.reader-frame').locator('body')).toContainText(/\S/);
});

test('theme toggle flips the document theme and persists', async ({ page }) => {
    const themeOf = () => page.evaluate(() => document.documentElement.dataset.theme);
    const before = await themeOf();
    await page.locator('#themeBtn').click();
    const after = await themeOf();
    expect(after).not.toBe(before);

    // Persisted to localStorage so a reload keeps it.
    const saved = await page.evaluate(() => localStorage.getItem('zeal-theme'));
    expect(saved).toBe(after);

    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    expect(await themeOf()).toBe(after);
});

test('an open page re-themes live without reloading the frame', async ({ page }) => {
    await search(page, 'echo');
    await results(page).first().click();
    await expect(page.locator('.reader-frame')).toBeVisible();
    // srcdoc is set ASYNCHRONOUSLY (the host fetches the page through the SW, then
    // assigns srcdoc). Wait for it to settle before capturing the baseline, else we
    // race the load and see srcdoc change for that reason, not a re-theme reload.
    await expect.poll(async () => (await page.locator('.reader-frame').getAttribute('srcdoc'))?.length || 0,
        { timeout: 10_000 }).toBeGreaterThan(50);
    const srcdocBefore = await page.locator('.reader-frame').getAttribute('srcdoc');
    await page.locator('#themeBtn').click();
    // Re-theme is a postMessage, not a frame reload — srcdoc is unchanged.
    const srcdocAfter = await page.locator('.reader-frame').getAttribute('srcdoc');
    expect(srcdocAfter).toBe(srcdocBefore);
});
