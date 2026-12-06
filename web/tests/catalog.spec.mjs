// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The add-docs dialog (SPEC §9.2): the docs catalog (one row per doc, one chip
// per version: enable, disable, update), local import, and removal of docs that
// aren't in the catalog. The catalog URL is pointed at the generated fixtures
// (web/tests/fixtures/catalog/, built by make-catalog-fixtures.mjs) through
// localStorage['zeal-catalog-url'].

import { test, expect } from '@playwright/test';
import { bootApp, installFixtures, search, results } from './helpers.mjs';

const FIX = '/tests/fixtures/catalog';
const ERROR_COPY = "Can't reach the docs catalog. Installed docs still work.";

async function useCatalog(page, file) {
    await page.evaluate((url) => localStorage.setItem('zeal-catalog-url', url), `${FIX}/${file}`);
}

async function openDialog(page) {
    await page.locator('#getDocsets').click();
    await expect(page.locator('#catalog')).toBeVisible();
}

async function closeDialog(page) {
    await page.locator('#catalog button[data-close]').first().click();
    await expect(page.locator('#catalog')).toBeHidden();
}

const row = (page, doc) => page.locator(`#catalog-list [data-doc="${doc}"]`);
const chip = (page, id) => page.locator(`#catalog-list button[data-act="chip"][data-id="${id}"]`);

// The OPFS manifest, as the app wrote it.
const manifest = (page) => page.evaluate(async () => {
    try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('docsets');
        const fh = await dir.getFileHandle('index.json');
        return JSON.parse(await (await fh.getFile()).text()).docsets;
    } catch { return []; }
});

test('the dialog lists catalog docs, installed local docs and local import; no feed or proxy UI', async ({ page }) => {
    await installFixtures(page, ['bash']);
    await useCatalog(page, 'catalog.json');
    await expect(page.locator('#catalog')).toBeHidden();
    await openDialog(page);
    const body = page.locator('#catalogBody');

    await expect(row(page, 'click')).toContainText('Click');
    await expect(row(page, 'click').locator('.cat-icon')).toHaveText('Py');
    // 9 is published in a docdb format this app can't read: not offered.
    await expect(row(page, 'click').locator('button[data-act="chip"]')).toHaveText(['8', '7']);
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'false');
    await expect(row(page, 'click').locator('[data-act="update-doc"]')).toHaveCount(0);

    // The fixture docset isn't in the catalog: it stays removable on its own.
    await expect(body.locator('[data-act="remove"][data-name="Bash"]')).toBeVisible();

    await expect(body).not.toContainText(/proxy/i);
    await expect(body).not.toContainText(/feed/i);
    await expect(page.locator('#catalog [data-act="import-folder"]')).toBeVisible();
    await expect(page.locator('#catalog [data-act="import-zip"]')).toBeVisible();
    await expect(page.locator('#catalog .cat-storage')).toContainText('Storage used');

    await closeDialog(page);
});

test('removing an installed local docset deletes it from the rail and search', async ({ page }) => {
    await installFixtures(page);
    const count = await page.locator('#docsetList .rail-item').count();
    expect(count).toBeGreaterThan(0);

    await openDialog(page);
    // Two-click confirm on the Remove button (no native dialog).
    const removeBtn = page.locator('#catalog [data-act="remove"][data-name="Bash"]');
    await removeBtn.click();                       // arms: "Confirm"
    await expect(removeBtn).toHaveText(/Confirm/);
    await removeBtn.click();                       // confirms

    await expect(page.locator('#toast')).toContainText(/Removed Bash/, { timeout: 15_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(count - 1);
    await expect(page.locator('#docsetList')).not.toContainText('Bash');
});

test('enabling two versions labels both; disabling one removes it', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);

    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await chip(page, 'click@7').click();
    await expect(chip(page, 'click@7')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await closeDialog(page);

    const rail = page.locator('#docsetList .rail-item .label');
    await expect(rail).toHaveText(['Click 8', 'Click 7']);

    await search(page, 'click.command');
    await expect(results(page)).toHaveCount(2);
    // Equal scores, so either order is fine.
    expect((await results(page).locator('.ver').allInnerTexts()).sort()).toEqual(['7', '8']);
    await results(page).first().click();
    await expect(page.locator('.reader-head .rh-ds')).toHaveText(/^Click [78]$/);

    // Disable 7: it leaves the rail and search, and 8's badge goes (one version left).
    await openDialog(page);
    await chip(page, 'click@7').click();
    await expect(chip(page, 'click@7')).toHaveAttribute('aria-pressed', 'false', { timeout: 15_000 });
    await closeDialog(page);
    await expect(rail).toHaveText(['Click 8']);
    await search(page, 'click.command');
    await expect(results(page)).toHaveCount(1);
    await expect(results(page).locator('.ver')).toHaveCount(0);
    expect((await manifest(page)).map((m) => m.id)).toEqual(['click@8']);
});

test('a newer release shows as an update and "Update" replaces it', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await closeDialog(page);

    await useCatalog(page, 'catalog-update.json');
    await openDialog(page);
    const c8 = chip(page, 'click@8');
    await expect(c8).toHaveAttribute('data-state', 'update');
    await expect(c8).toHaveAttribute('aria-pressed', 'true');
    await expect(c8).toHaveAttribute('aria-label', /update available/i);
    await expect(c8.locator('.upd-dot')).toBeAttached();
    const update = row(page, 'click').locator('[data-act="update-doc"]');
    await expect(update).toHaveText('Update');
    await update.click();

    await expect(c8).toHaveAttribute('data-state', 'on', { timeout: 15_000 });
    await expect(update).toHaveCount(0);
    const [m] = await manifest(page);
    expect([m.id, m.release]).toEqual(['click@8', '8.1.8']);
    await closeDialog(page);
    await expect(page.locator('#docsetList .rail-item .label')).toHaveText(['Click 8']);
});

test('a catalog that cannot load shows the error with Retry; installed docs still search', async ({ page }) => {
    await installFixtures(page, ['bash']);
    await useCatalog(page, 'missing.json');
    await openDialog(page);
    await expect(page.locator('#catalogBody')).toContainText(ERROR_COPY);
    const retry = page.locator('#catalog [data-act="retry-catalog"]');
    await expect(retry).toHaveText('Retry');
    // The installed doc is still listed (removable) while the catalog is down.
    await expect(page.locator('#catalog [data-act="remove"][data-name="Bash"]')).toBeVisible();
    await closeDialog(page);

    await search(page, 'echo');
    expect(await results(page).count()).toBeGreaterThan(0);

    // Retry (with the dialog still open) picks up a reachable catalog.
    await openDialog(page);
    await expect(retry).toBeVisible();
    await useCatalog(page, 'catalog.json');
    await retry.click();
    await expect(row(page, 'click')).toBeVisible();
    await expect(page.locator('#catalogBody')).not.toContainText(ERROR_COPY);
});

test('with no catalog URL configured the dialog shows the error and local import', async ({ page }) => {
    await bootApp(page);
    await openDialog(page);
    await expect(page.locator('#catalogBody')).toContainText(ERROR_COPY);
    await expect(page.locator('#catalog [data-act="retry-catalog"]')).toBeVisible();
    await expect(page.locator('#catalog [data-act="import-zip"]')).toBeVisible();
});

test('a download with the wrong sha256 is refused and nothing is installed', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog-badsha.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(page.locator('#toast')).toHaveText("Couldn't download Click 8. Try again.", { timeout: 15_000 });
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'false');
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'off');
    expect(await manifest(page)).toEqual([]);
    await closeDialog(page);
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);
});

test('a failed update keeps the installed version working', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    const before = (await manifest(page))[0];
    await closeDialog(page);

    // The bad-sha catalog lists a different sha for 8, so it reads as an update.
    await useCatalog(page, 'catalog-badsha.json');
    await openDialog(page);
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'update');
    await chip(page, 'click@8').click();
    await expect(page.locator('#toast')).toHaveText("Couldn't download Click 8. Try again.", { timeout: 15_000 });
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'update');
    expect(await manifest(page)).toEqual([before]);
    await closeDialog(page);

    // Still installed and readable after a reload (the OPFS copy is intact).
    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await search(page, 'click.command');
    await expect(results(page)).toHaveCount(1);
    await results(page).first().click();
    await expect(page.frameLocator('.reader-frame').locator('body')).toContainText(/command/i);
});

test('not enough storage stops the download with a toast', async ({ page }) => {
    await page.addInitScript(() => {
        navigator.storage.estimate = async () => ({ usage: 900, quota: 1000 });
    });
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await expect(page.locator('#catalog .cat-storage')).toHaveText('Storage used: 900 B of 1000 B');
    await chip(page, 'click@8').click();
    await expect(page.locator('#toast')).toHaveText(/^Not enough storage for Click 8 \(\d+(\.\d)? KB needed\)$/);
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'false');
    expect(await manifest(page)).toEqual([]);
});

test('version chips work from the keyboard and keep focus', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    const c7 = chip(page, 'click@7');
    await c7.focus();
    await page.keyboard.press('Enter');
    await expect(c7).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(c7).toBeFocused();
    await page.keyboard.press('Space');
    await expect(c7).toHaveAttribute('aria-pressed', 'false', { timeout: 15_000 });
    await expect(c7).toBeFocused();
});
