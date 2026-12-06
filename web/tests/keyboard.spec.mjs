// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Keyboard navigation (SPEC: ↑↓ / ↵ / `/` / Esc) — the keyboard-first UX Zeal is
// known for, here over the web result list.

import { test, expect } from '@playwright/test';
import { installFixtures, search, results } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test('"/" focuses the all-docs search field from anywhere', async ({ page }) => {
    await page.locator('body').click();          // move focus off the inputs
    await page.keyboard.press('/');
    // "/" targets the header's all-docs search (#global-q), like Cmd/Ctrl+K.
    await expect(page.locator('#global-q')).toBeFocused();
    // The "/" itself must not be typed into the field.
    await expect(page.locator('#global-q')).toHaveValue('');
});

test('"/" types normally inside a search field', async ({ page }) => {
    for (const id of ['#global-q', '#q']) {
        const field = page.locator(id);
        await field.click();
        await page.keyboard.type('a/b');
        await expect(field).toHaveValue('a/b');
        await expect(field).toBeFocused();
        await field.fill('');
    }
});

test('ArrowDown / ArrowUp move the selection', async ({ page }) => {
    await search(page, 'e');
    // First row auto-selected after a query.
    await expect(results(page).nth(0)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(results(page).nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(results(page).nth(0)).toHaveAttribute('aria-selected', 'false');
    await page.keyboard.press('ArrowUp');
    await expect(results(page).nth(0)).toHaveAttribute('aria-selected', 'true');
});

test('selection opens the reader', async ({ page }) => {
    await search(page, 'echo');
    await page.keyboard.press('ArrowDown');
    // Moving selection opens the doc in the reader frame.
    await expect(page.locator('.reader-frame')).toBeVisible();
});

test('Escape clears a non-empty query', async ({ page }) => {
    await search(page, 'echo');
    await expect(page.locator('#q')).toHaveValue('echo');
    await page.locator('#q').press('Escape');
    await expect(page.locator('#q')).toHaveValue('');
});
