// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Legacy storage cleanup. Docs installed by older builds (per-docset .dsidx +
// Documents/ tree, no `docdb` flag in the manifest) can't be read any more; on
// boot the app removes them, says so once, and carries on empty.

import { test, expect } from '@playwright/test';
import { bootApp } from './helpers.mjs';

const NOTICE = 'Your installed docs were cleared by an update. Add them again from Browse docs.';

test('old-layout docs are cleared once, with a one-time notice', async ({ page }) => {
    await bootApp(page);

    // Write an old-layout install: a manifest entry without `docdb` and its files.
    await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const docsets = await root.getDirectoryHandle('docsets', { create: true });
        const write = async (dir, name, text) => {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(text);
            await w.close();
        };
        const res = await (await (await docsets.getDirectoryHandle('old', { create: true }))
            .getDirectoryHandle('Contents', { create: true }))
            .getDirectoryHandle('Resources', { create: true });
        await write(res, 'docSet.dsidx', 'not really sqlite');
        await write(docsets, 'index.json', JSON.stringify({ docsets: [{
            id: 'old', name: 'Old Docs', color: '#888888', icon: 'O',
            index: 'Contents/Resources/docSet.dsidx', documents: 'Contents/Resources/Documents',
        }] }));
    });

    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });

    const banners = page.locator('#banners .banner');
    await expect(banners).toHaveCount(1);
    await expect(banners.first()).toHaveText(new RegExp(NOTICE.replace(/\./g, '\\.')));
    await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);

    const state = await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const docsets = await root.getDirectoryHandle('docsets');
        const manifest = JSON.parse(await (await (await docsets.getFileHandle('index.json')).getFile()).text());
        let oldDir = true;
        try { await docsets.getDirectoryHandle('old'); } catch { oldDir = false; }
        return { manifest, oldDir };
    });
    expect(state.manifest.docsets).toEqual([]);
    expect(state.oldDir).toBe(false);

    // Second reload: nothing left to clear, so no notice.
    await page.reload();
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    await expect(page.locator('#banners .banner')).toHaveCount(0);
});
