// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Boot + OPFS/Service-Worker backend. The app ships no docs: a fresh profile
// boots to the "No docs yet" empty state, and once docdb files are in OPFS the
// registry builds across them and the UI comes live.

import { test, expect } from '@playwright/test';
import { bootApp, installFixtures } from './helpers.mjs';

test('a fresh profile boots empty and offers to browse docs', async ({ page }) => {
    const dbstat = await bootApp(page);
    expect(dbstat).toMatch(/0 symbols · 0 docsets · offline/);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);

    const empty = page.locator('#content');
    await expect(empty.getByRole('heading', { name: 'No docs yet' })).toBeVisible();
    await expect(empty).toContainText('Add documentation to start searching.');

    // "Browse docs" opens the catalog dialog.
    await empty.getByRole('button', { name: 'Browse docs' }).click();
    await expect(page.locator('#catalog')).toBeVisible();
});

test('boots over installed docdb files and reports the offline backend', async ({ page }) => {
    const dbstat = await installFixtures(page);

    // dbstat shape: "<n> symbols · 3 docsets · offline".
    expect(dbstat).toMatch(/[\d,]+ symbols · 3 docsets · offline/);

    const railItems = page.locator('#docsetList .rail-item');
    await expect(railItems).toHaveCount(3);
    await expect(page.locator('#docsetList')).toContainText('Bash');
    await expect(page.locator('#docsetList')).toContainText('Lua');
    await expect(page.locator('#docsetList')).toContainText('Redis');

    // The type rail aggregated some types across docsets.
    await expect(page.locator('#typeList .rail-item').first()).toBeVisible();

    // The welcome state (not the empty state) rendered into the content pane.
    await expect(page.locator('#content')).not.toContainText('No docs yet');
    await expect(page.locator('#content')).toContainText(/.+/);
});

test('the Service Worker takes control (OPFS backend active)', async ({ page }) => {
    await bootApp(page);
    const controlled = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return false;
        await navigator.serviceWorker.ready;
        return Boolean(navigator.serviceWorker.controller);
    });
    expect(controlled).toBe(true);
});

test('installed docs persist across a reload', async ({ page }) => {
    await installFixtures(page);
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
});
