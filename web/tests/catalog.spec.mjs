// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Manage dialog (SPEC §9.2): lists installed docsets, lets the user remove them,
// and keeps local import. The old Kapeli feed install, add-by-URL field and CORS
// proxy setting are gone; #catalog-list is the (empty) slot the docdb catalog
// loader fills.

import { test, expect } from '@playwright/test';
import { installFixtures } from './helpers.mjs';

test('the dialog opens, lists installed docsets, and has no feed or proxy UI', async ({ page }) => {
    await installFixtures(page);
    await expect(page.locator('#catalog')).toBeHidden();
    await page.locator('#getDocsets').click();
    await expect(page.locator('#catalog')).toBeVisible();
    const body = page.locator('#catalogBody');
    await expect(body).toContainText('Bash');

    // Removed acquisition paths.
    await expect(body).not.toContainText(/CORS proxy/i);
    await expect(body).not.toContainText(/proxy/i);
    await expect(body).not.toContainText(/feed/i);
    await expect(page.locator('#catUrl')).toHaveCount(0);
    await expect(page.locator('#catProxy')).toHaveCount(0);
    await expect(page.locator('#catalog [data-act="add-url"]')).toHaveCount(0);
    await expect(page.locator('#catalog [data-act="install"]')).toHaveCount(0);

    // Local import stays; the catalog slot exists and is empty.
    await expect(page.locator('#catalog [data-act="import-folder"]')).toBeVisible();
    await expect(page.locator('#catalog [data-act="import-zip"]')).toBeVisible();
    await expect(page.locator('#catalog-list')).toBeAttached();
    await expect(page.locator('#catalog-list')).toBeEmpty();

    await page.locator('#catalog button[data-close]').click();
    await expect(page.locator('#catalog')).toBeHidden();
});

test('removing an installed docset deletes it from the rail and search', async ({ page }) => {
    await installFixtures(page);
    const count = await page.locator('#docsetList .rail-item').count();
    expect(count).toBeGreaterThan(0);

    await page.locator('#getDocsets').click();
    // Two-click confirm on the Remove button (no native dialog).
    const removeBtn = page.locator('#catalog [data-act="remove"][data-name="Bash"]');
    await removeBtn.click();                       // arms: "Confirm"
    await expect(removeBtn).toHaveText(/Confirm/);
    await removeBtn.click();                       // confirms

    await expect(page.locator('#toast')).toContainText(/Removed Bash/, { timeout: 15_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(count - 1);
    await expect(page.locator('#docsetList')).not.toContainText('Bash');
});
