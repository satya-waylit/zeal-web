// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// In-page links. A link to `other.html#frag` must open the entry that `frag`
// names — real docsets keep many entries on one page, told apart only by their
// fragment, so matching on the page path alone opens the wrong one.

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { bootApp, search, results } from './helpers.mjs';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'Fixture.docset.zip');

test('clicking a link to another entry with #frag opens that entry', async ({ page }) => {
    await bootApp(page);
    await page.setInputFiles('#docsetZip', FIXTURE);
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    await search(page, 'zealFixtureWidget');
    await results(page).first().click();
    const link = page.frameLocator('.reader-frame').locator('#to-part-a');
    await expect(link).toHaveCount(1);
    await link.click();

    // second.html carries two entries (part-a, part-b); the link names part-a.
    await expect(page.locator('.reader-head .rh-name')).toHaveText('zealFixturePartA', { timeout: 15_000 });
    await expect(page.frameLocator('.reader-frame').locator('#part-a')).toBeVisible();
});
