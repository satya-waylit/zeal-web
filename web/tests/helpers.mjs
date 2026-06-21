// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Shared helpers for the integration specs.

import { expect } from '@playwright/test';

// Boot the app and wait until it is fully ready: the registry is built, OPFS is
// seeded (or the dev-server fallback is up), and the search field is enabled.
// Returns the dbstat text (e.g. "5,231 symbols · 3 docsets · offline") so callers
// can assert on the seeded totals.
export async function bootApp(page) {
    await page.goto('/');
    // #q is disabled in index.html and only enabled once main() finishes building
    // the registry — the single best "app is live" signal.
    await expect(page.locator('#q')).toBeEnabled({ timeout: 20_000 });
    const dbstat = (await page.locator('#dbstat').textContent())?.trim() || '';
    return dbstat;
}

// Type a query into the search field and wait for the results meta to settle into
// a "<n> hits" readout (the app re-runs the query on a rAF after each input).
export async function search(page, text) {
    const q = page.locator('#q');
    await q.fill(text);
    await expect(page.locator('#meta')).toContainText(/hit|nothing here/, { timeout: 10_000 });
}

// The visible result rows.
export const results = (page) => page.locator('#results .result');
