// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Accessibility behaviour (ROADMAP P1 a11y). The static contrast audit lives in
// web/a11y-contrast.test.mjs (node); this drives the real browser to prove the
// dynamic ARIA contract: the search combobox + result listbox, rail facets as
// toggle buttons, landmark labels, and the catalog dialog's focus trap +
// return-focus. These are the semantics a screen-reader / keyboard user relies on
// and that a refactor could silently break.

import { test, expect } from '@playwright/test';
import { installFixtures, search } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test('the search field is a combobox that owns the result listbox', async ({ page }) => {
    const q = page.locator('#q');
    await expect(q).toHaveAttribute('role', 'combobox');
    await expect(q).toHaveAttribute('aria-controls', 'results');
    await expect(q).toHaveAttribute('aria-expanded', 'false'); // nothing listed yet
    await expect(page.locator('#results')).toHaveAttribute('role', 'listbox');

    await search(page, 'e');
    // With results, the listbox is "expanded" and the active option is tracked via
    // aria-activedescendant (focus stays in the input — the combobox pattern).
    await expect(q).toHaveAttribute('aria-expanded', 'true');
    await expect(q).toHaveAttribute('aria-activedescendant', 'opt-0');
    await expect(page.locator('#opt-0')).toHaveAttribute('aria-selected', 'true');

    // ↓ moves the active descendant without moving DOM focus off the input.
    await page.keyboard.press('ArrowDown');
    await expect(q).toHaveAttribute('aria-activedescendant', 'opt-1');
    await expect(page.locator('#opt-1')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#opt-0')).toHaveAttribute('aria-selected', 'false');
    await expect(q).toBeFocused();
});

test('rail facets are keyboard-operable toggle buttons', async ({ page }) => {
    const bash = page.locator('#docsetList .rail-item', { hasText: 'Bash' });
    await expect(bash).toHaveJSProperty('tagName', 'BUTTON');
    await expect(bash).toHaveAttribute('aria-pressed', 'false');
    // Operate it by keyboard (focus + Enter), not just a synthetic click.
    await bash.focus();
    await expect(bash).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(bash).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Enter');
    await expect(bash).toHaveAttribute('aria-pressed', 'false');
});

test('landmarks are labelled', async ({ page }) => {
    await expect(page.locator('nav.rail')).toHaveAttribute('aria-label', /docset/i);
    await expect(page.locator('section.results')).toHaveAttribute('aria-label', /search/i);
    await expect(page.locator('section.content')).toHaveAttribute('aria-label', /reader|documentation/i);
    await expect(page.locator('main.workspace')).toBeVisible();
});

test('the catalog dialog traps focus and restores it on close', async ({ page }) => {
    const trigger = page.locator('#getDocsets');
    await trigger.click();

    const card = page.locator('.modal-card');
    await expect(card).toBeVisible();
    // Focus moved into the dialog (the close button is the first control).
    await expect(card.locator('button[data-close]')).toBeFocused();

    // Tab repeatedly: focus must never leave the dialog card (the trap wraps).
    for (let i = 0; i < 24; i++) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(() =>
            document.querySelector('.modal-card').contains(document.activeElement));
        expect(inside).toBe(true);
    }
    // Shift+Tab from the first control wraps to the last (still inside).
    await card.locator('button[data-close]').focus();
    await page.keyboard.press('Shift+Tab');
    const stillInside = await page.evaluate(() =>
        document.querySelector('.modal-card').contains(document.activeElement));
    expect(stillInside).toBe(true);

    // Escape closes and returns focus to the trigger that opened it.
    await page.keyboard.press('Escape');
    await expect(page.locator('#catalog')).toBeHidden();
    await expect(trigger).toBeFocused();
});

// The old add-docset menu became the "Get & manage" button, which opens the
// catalog dialog: it announces the dialog it controls and whether it is open.
test('the catalog dialog trigger reflects its expanded state', async ({ page }) => {
    const add = page.locator('#getDocsets');
    await expect(add).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(add).toHaveAttribute('aria-controls', 'catalog');
    await expect(add).toHaveAttribute('aria-expanded', 'false');
    await add.click();
    await expect(page.locator('#catalog')).toBeVisible();
    await expect(add).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('#catalog')).toBeHidden();
    await expect(add).toHaveAttribute('aria-expanded', 'false');
});
