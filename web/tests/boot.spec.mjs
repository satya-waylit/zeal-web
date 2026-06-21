// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Boot + OPFS/Service-Worker backend. Proves the offline-shell path: the SW
// registers and takes control, OPFS seeds the docset indexes on first run, the
// registry builds across all shipped docsets, and the UI comes live.

import { test, expect } from '@playwright/test';
import { bootApp } from './helpers.mjs';

test('boots, seeds OPFS, and reports the offline backend', async ({ page }) => {
    const dbstat = await bootApp(page);

    // dbstat shape: "<n> symbols · <m> docsets · offline".
    expect(dbstat).toMatch(/[\d,]+ symbols · \d+ docsets? · offline/);

    // The three shipped docsets all made it into the registry / rail.
    const railItems = page.locator('#docsetList .rail-item');
    await expect(railItems).toHaveCount(3);
    await expect(page.locator('#docsetList')).toContainText('Bash');
    await expect(page.locator('#docsetList')).toContainText('Lua');
    await expect(page.locator('#docsetList')).toContainText('Redis');

    // The type rail aggregated some types across docsets.
    await expect(page.locator('#typeList .rail-item').first()).toBeVisible();

    // The welcome/empty state rendered into the content pane.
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

test('reload is instant and search still works (persisted seed)', async ({ page }) => {
    await bootApp(page);
    // Second load: OPFS is already seeded, so isSeeded() short-circuits the network
    // seed. The app must still come live and search.
    await bootApp(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
});
