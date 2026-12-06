// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// A docset whose index points at a page the docdb doesn't hold: opening that
// entry shows the reader's error page instead of a blank or stuck frame.

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { bootApp, search, results } from './helpers.mjs';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'Fixture.docset.zip');

test('an entry whose page is missing shows "Couldn\'t load this page"', async ({ page }) => {
    await bootApp(page);
    await page.setInputFiles('#docsetZip', FIXTURE);
    await expect(page.locator('#toast')).toContainText(/Imported Fixture Docs/, { timeout: 20_000 });

    await search(page, 'zealFixtureMissing');
    await expect(results(page).first().locator('.name')).toContainText('zealFixtureMissing');
    await results(page).first().click();

    await expect(page.frameLocator('.reader-frame').locator('body'))
        .toContainText("Couldn't load this page");
});
