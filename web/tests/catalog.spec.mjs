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
    await expect(row(page, 'click').locator('button[data-act="chip"] .ver-num')).toHaveText(['8', '7']);
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'false');
    // Each off chip shows its download size, and its accessible name says it too.
    const SIZE = /^\d+(\.\d)? KB$/;
    for (const id of ['click@8', 'click@7']) {
        await expect(chip(page, id).locator('.ver-size')).toBeVisible();
        await expect(chip(page, id).locator('.ver-size')).toHaveText(SIZE);
        const size = await chip(page, id).locator('.ver-size').textContent();
        await expect(chip(page, id)).toHaveAccessibleName(`Click ${id.split('@')[1]}, ${size}`);
    }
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
    await search(page, 'click.group');            // only in the 8.1.8 build
    await expect(results(page)).toHaveCount(0);

    await useCatalog(page, 'catalog-update.json');
    await openDialog(page);
    const c8 = chip(page, 'click@8');
    await expect(c8).toHaveAttribute('data-state', 'update');
    await expect(c8).toHaveAttribute('aria-pressed', 'true');
    await expect(c8).toHaveAccessibleName(/^Click 8, update available, \d+(\.\d)? KB$/);
    await expect(c8.locator('.ver-size')).toBeVisible();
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

    // Search and the reader use the new copy, live and after a reload.
    for (const reload of [false, true]) {
        if (reload) { await page.reload(); await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 }); }
        await search(page, 'click.group');
        await expect(results(page)).toHaveCount(1);
        await results(page).first().click();
        await expect(page.frameLocator('.reader-frame').locator('.fixture-release')).toHaveText('Release 8.1.8');
    }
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

// Each dialog open refetches the catalog. A slow earlier fetch must not land on
// top of a newer one: only the latest request may set the rows or the error.
test('a slow, failing earlier catalog fetch does not overwrite a newer one', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    let calls = 0;
    let releaseFirst;
    const firstHeld = new Promise((r) => { releaseFirst = r; });
    let firstSeen;
    const firstArrived = new Promise((r) => { firstSeen = r; });
    await page.route('**/catalog.json', async (route) => {
        if (++calls === 1) {
            firstSeen();
            await firstHeld;
            await route.fulfill({ status: 500, body: 'down' });
        } else {
            await route.continue();
        }
    });

    await openDialog(page);
    await firstArrived;
    await closeDialog(page);
    await openDialog(page);
    await expect(row(page, 'click')).toBeVisible();

    releaseFirst();
    await expect.poll(() => calls).toBe(2);
    await page.waitForTimeout(500);
    await expect(row(page, 'click')).toBeVisible();
    await expect(page.locator('#catalogBody')).not.toContainText(ERROR_COPY);
});

test('clearing the catalog URL while a fetch is in flight keeps the "not set up" state', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    let releaseFirst;
    const firstHeld = new Promise((r) => { releaseFirst = r; });
    let firstSeen;
    const firstArrived = new Promise((r) => { firstSeen = r; });
    await page.route('**/catalog.json', async (route) => {
        firstSeen();
        await firstHeld;
        await route.continue();
    });

    await openDialog(page);
    await firstArrived;
    await closeDialog(page);
    await page.evaluate(() => localStorage.removeItem('zeal-catalog-url'));
    await openDialog(page);
    const unset = 'No docs catalog is set up yet. You can still add docs from local files.';
    await expect(page.locator('#catalogBody')).toContainText(unset);

    releaseFirst();
    await page.waitForTimeout(500);
    await expect(page.locator('#catalogBody')).toContainText(unset);
    await expect(row(page, 'click')).toHaveCount(0);
});

test('with no catalog URL configured the dialog says so, without Retry, and offers local import', async ({ page }) => {
    await bootApp(page);
    await openDialog(page);
    await expect(page.locator('#catalogBody'))
        .toContainText('No docs catalog is set up yet. You can still add docs from local files.');
    await expect(page.locator('#catalogBody')).not.toContainText(ERROR_COPY);
    await expect(page.locator('#catalog [data-act="retry-catalog"]')).toHaveCount(0);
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

test('the storage check asks for twice the download size free', async ({ page }) => {
    const res = await page.request.get(`${FIX}/catalog.json`);
    const size = (await res.json()).docs[0].versions.find((v) => v.id === 'click@8').size;
    // Room for the file once, but not twice: refused.
    await page.addInitScript((free) => {
        navigator.storage.estimate = async () => ({ usage: 0, quota: free });
    }, Math.floor(size * 1.5));
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    const kb = (n) => `${(n / 1024).toFixed(n / 1024 < 10 ? 1 : 0)} KB`;
    await expect(page.locator('#toast')).toHaveText(`Not enough storage for Click 8 (${kb(size * 2)} needed)`);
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

test('two installs started together both stay installed after a reload', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    // Both clicks land before either install finishes.
    await chip(page, 'click@8').click();
    await chip(page, 'click@7').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(chip(page, 'click@7')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(chip(page, 'click@8')).not.toHaveAttribute('aria-busy', 'true');
    await expect(chip(page, 'click@7')).not.toHaveAttribute('aria-busy', 'true');
    expect((await manifest(page)).map((m) => m.id).sort()).toEqual(['click@7', 'click@8']);

    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await expect(page.locator('#docsetList .rail-item .label')).toHaveText(['Click 8', 'Click 7']);
});

test('a double click on an off chip downloads once', async ({ page }) => {
    const downloads = [];
    page.on('request', (req) => { if (req.url().endsWith('.docdb') && req.url().includes('/catalog/docs/')) downloads.push(req.url()); });
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').dblclick();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(chip(page, 'click@8')).not.toHaveAttribute('aria-busy', 'true');
    expect(downloads).toHaveLength(1);
    expect((await manifest(page)).map((m) => m.id)).toEqual(['click@8']);
});

test('a catalog colour that tries to break out of a style attribute is replaced', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog-badcolor.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await closeDialog(page);
    await search(page, 'click.command');
    await results(page).first().click();
    await expect(page.locator('.reader-head')).toBeVisible();
    // Reload so the stored manifest colour goes through boot too.
    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await search(page, 'click.command');
    await results(page).first().click();
    await openDialog(page);

    expect((await manifest(page))[0].color).toBe('#8b909c');
    expect(await page.locator('[onfocus]').count()).toBe(0);
    const html = await page.content();
    expect(html).not.toContain('onfocus');
    expect(html).not.toContain('__pwned');
    await page.locator('#docsetList .rail-item').first().focus();
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
});

test('concurrent manifest writes (installs + a remove) never drop an entry', async ({ page }) => {
    await bootApp(page);
    const ids = await page.evaluate(async () => {
        const opfs = await import('/opfs.mjs');   // the app's own module instance
        const bytes = new Uint8Array([1, 2, 3]);
        await opfs.installDocDb({ id: 'gone', name: 'Gone' }, bytes);
        await Promise.all([
            ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => opfs.installDocDb({ id, name: id.toUpperCase() }, bytes)),
            opfs.removeDocset('gone'),
        ]);
        return (await opfs.listDocsets()).map((m) => m.id).sort();
    });
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
});

test('a version with an update can be removed without updating it', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    // Up to date: its chip removes it, so it isn't repeated under Installed.
    await expect(page.locator('#catalog [data-act="remove"][data-id="click@8"]')).toHaveCount(0);
    await closeDialog(page);

    await useCatalog(page, 'catalog-update.json');
    await openDialog(page);
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'update');
    const remove = page.locator('#catalog [data-act="remove"][data-id="click@8"]');
    await expect(remove).toBeVisible();
    await expect(remove.locator('xpath=ancestor::li')).toContainText('Update available');
    const downloads = [];
    page.on('request', (req) => { if (req.url().endsWith('.docdb') && req.url().includes('/catalog/docs/')) downloads.push(req.url()); });
    await remove.click();                          // arms
    await expect(remove).toHaveText(/Confirm/);
    await remove.click();                          // confirms
    await expect(page.locator('#toast')).toContainText('Removed Click 8.', { timeout: 15_000 });
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'off');
    await expect(remove).toHaveCount(0);
    expect(downloads).toEqual([]);                 // nothing was downloaded

    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);
    expect(await manifest(page)).toEqual([]);
});

test('Remove is locked while that version is updating; the update lands cleanly', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await closeDialog(page);

    // Hold the 8.1.8 download until the test lets it go.
    let release;
    const held = new Promise((r) => { release = r; });
    let requested = false;
    await page.route('**/catalog/docs/click/8/*8.1.8*.docdb', async (route) => {
        requested = true;
        await held;
        await route.continue();
    });

    await useCatalog(page, 'catalog-update.json');
    await openDialog(page);
    const remove = page.locator('#catalog [data-act="remove"][data-id="click@8"]');
    await expect(remove).toBeEnabled();
    await row(page, 'click').locator('[data-act="update-doc"]').click();
    await expect.poll(() => requested).toBe(true);

    // Mid-update: Remove is disabled, and clicks that reach it anyway do nothing.
    await expect(remove).toBeDisabled();
    await remove.dispatchEvent('click');
    await remove.dispatchEvent('click');
    await expect(remove).not.toHaveText(/Confirm/);

    release();
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'on', { timeout: 15_000 });
    await expect(page.locator('#toast')).toHaveText('Updated Click 8.');
    await expect(remove).toHaveCount(0);           // up to date: its chip removes it now
    const [m] = await manifest(page);
    expect([m.id, m.release]).toEqual(['click@8', '8.1.8']);

    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await expect(page.locator('#docsetList .rail-item .label')).toHaveText(['Click 8']);
});

test('a version removed while its row update is still running is not reinstalled', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    for (const id of ['click@8', 'click@7']) {
        await chip(page, id).click();
        await expect(chip(page, id)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    }
    await closeDialog(page);

    // Hold the first update (8.1.8) so the row's batch is mid-way when 7 is removed.
    let release;
    const held = new Promise((r) => { release = r; });
    let requested = false;
    const downloads7 = [];
    await page.route('**/catalog/docs/click/8/*8.1.8*.docdb', async (route) => { requested = true; await held; await route.continue(); });
    page.on('request', (req) => { if (/\/catalog\/docs\/click\/7\//.test(req.url())) downloads7.push(req.url()); });

    await useCatalog(page, 'catalog-update-both.json');
    await openDialog(page);
    await expect(chip(page, 'click@7')).toHaveAttribute('data-state', 'update');
    await row(page, 'click').locator('[data-act="update-doc"]').click();
    await expect.poll(() => requested).toBe(true);

    const remove7 = page.locator('#catalog [data-act="remove"][data-id="click@7"]');
    await remove7.click();                         // arms
    await remove7.click();                         // confirms
    await expect(page.locator('#toast')).toContainText('Removed Click 7.', { timeout: 15_000 });

    release();
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'on', { timeout: 15_000 });
    await expect(chip(page, 'click@7')).toHaveAttribute('data-state', 'off');
    expect(downloads7).toEqual([]);
    expect((await manifest(page)).map((m) => `${m.id} ${m.release}`)).toEqual(['click@8 8.1.8']);
});

test('an update whose search index is missing is refused before it replaces the install', async ({ page }) => {
    await bootApp(page);
    await useCatalog(page, 'catalog.json');
    await openDialog(page);
    await chip(page, 'click@8').click();
    await expect(chip(page, 'click@8')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    const before = (await manifest(page))[0];
    await closeDialog(page);

    // Checksum matches; meta + files are fine; searchIndex was dropped.
    await useCatalog(page, 'catalog-badindex.json');
    await openDialog(page);
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'update');
    await row(page, 'click').locator('[data-act="update-doc"]').click();
    await expect(page.locator('#toast')).toHaveText("Couldn't download Click 8. Try again.", { timeout: 15_000 });
    await expect(chip(page, 'click@8')).toHaveAttribute('data-state', 'update');
    expect(await manifest(page)).toEqual([before]);
    await closeDialog(page);

    // The old 8 still searches and reads, live and after a reload.
    for (const reload of [false, true]) {
        if (reload) { await page.reload(); await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 }); }
        await expect(page.locator('#docsetList .rail-item .label')).toHaveText(['Click 8']);
        await search(page, 'click.command');
        await expect(results(page)).toHaveCount(1);
        await results(page).first().click();
        await expect(page.frameLocator('.reader-frame').locator('.fixture-release')).toHaveText('Release 8.1.7');
    }
});
