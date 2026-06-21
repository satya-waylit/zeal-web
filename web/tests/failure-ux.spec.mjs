// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Failure UX (ROADMAP P1 "graceful degradation"). The classification logic is
// unit-tested in failures.test.mjs; this proves the WIRING end-to-end: when the
// offline/storage backend is unavailable, the app still boots read-only against
// the built-in docsets, says so in a persistent banner, refuses imports with a
// clear message, and lets the user dismiss the notice.
//
// We simulate an unsupported environment by removing `navigator.serviceWorker`
// before any page script runs (addInitScript) — the most faithful stand-in for a
// browser/context without a Service Worker, which forces app.js down its
// dev-server fallback (the same path a private window or insecure origin takes).

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures', 'Fixture.docset.zip');

test.describe('degraded mode (no Service Worker)', () => {
    test.beforeEach(async ({ page }) => {
        // Strip the SW API before the app loads → registerServiceWorker() bails,
        // opfsBackend stays false, and the dev-server fallback serves the bundles.
        await page.addInitScript(() => {
            try { Object.defineProperty(navigator, 'serviceWorker', { get: () => undefined }); }
            catch { /* some engines forbid redefining; the delete below covers it */ }
            try { delete navigator.serviceWorker; } catch { /* ignore */ }
        });
    });

    test('boots read-only and shows the limited-mode banner', async ({ page }) => {
        await page.goto('/');
        // The app still comes live (dev-server fallback over the static bundles).
        await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });

        // The degraded notice is real UI, not a console.warn.
        const banner = page.locator('#banners .banner-warn');
        await expect(banner).toHaveCount(1);
        await expect(banner).toContainText(/Limited mode/i);
        await expect(banner).toContainText(/Service Worker/i);
        await expect(banner).toContainText(/importing and offline use are disabled/i);

        // Read-only still works: the built-in docsets loaded and search runs.
        await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
        await page.locator('#q').fill('echo');
        await expect(page.locator('#meta')).toContainText(/hit|nothing here/, { timeout: 10_000 });
    });

    test('refuses an import with an actionable message', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });

        // Picking a (valid) zip in degraded mode must be refused clearly — not
        // silently swallowed and not a stack trace.
        await page.setInputFiles('#docsetZip', FIXTURE);
        await expect(page.locator('#toast')).toContainText(/needs the OPFS\/Service-Worker backend/i, { timeout: 10_000 });

        // It did not actually install: still the three built-in docsets.
        await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);
    });

    test('the banner can be dismissed', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });

        const banner = page.locator('#banners .banner-warn');
        await expect(banner).toHaveCount(1);
        await banner.locator('.banner-x').click();
        await expect(banner).toHaveCount(0);
        // With no notices left, the banner host collapses (hidden).
        await expect(page.locator('#banners')).toBeHidden();
    });
});
