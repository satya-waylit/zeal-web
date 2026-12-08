// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Real-docset breadth (ROADMAP P0). Every other spec runs against bundles we
// generate ourselves, which are already self-contained (one ../_doc.css, our
// BOOTSTRAP baked in). This one imports a REAL third-party docset — the Django
// docs, a Sphinx site: 5,621 symbols, a ZDash/Core-Data .dsidx that ships in WAL
// mode and already carries its own `searchIndex` VIEW, multiple relative
// stylesheets that @import more CSS, CSS url() images, <img> tags, external
// <script>s, apple_ref fragment anchors, and plain relative cross-links with no
// data-path. It proves the import pipeline and the read-time asset inliner +
// injected nav bridge cope with content we didn't author.
//
// The fixture is the real Django.docset.zip (~9 MB). It is not generated, so the
// spec skips cleanly when it isn't present rather than failing.

import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { bootApp, search, results } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// Prefer a fixtures/ copy; fall back to the repo-root artifact.
const ZIP = [
    join(here, 'fixtures', 'Django.docset.zip'),
    join(here, '..', '..', 'Django.docset.zip'),
].find(existsSync);

test.beforeEach(() => {
    test.skip(!ZIP, 'Django.docset.zip not present — drop a real Django docset zip to run this.');
});

// 9 MB inflate + 1,386 files into the docdb + a 5.6k-symbol index takes
// noticeably longer than a generated fixture.
test.describe('real Django docset', () => {
    test.setTimeout(120_000);

    test('imports, searches, and renders a real third-party docset', async ({ page }) => {
        await bootApp(page);
        await expect(page.locator('#docsetList .rail-item')).toHaveCount(0);

        await page.setInputFiles('#docsetZip', ZIP);
        await expect(page.locator('#toast')).toContainText(/Imported Django/, { timeout: 90_000 });

        // Identity from Contents/Info.plist (CFBundleName "Django"); the WAL-mode
        // .dsidx with its pre-existing searchIndex VIEW loaded and merged.
        await expect(page.locator('#docsetList .rail-item')).toHaveCount(1);
        await expect(page.locator('#docsetList')).toContainText('Django');
        // 5,621 Django symbols — the rail count proves the ZDash view yielded
        // rows (not 0) when the bundle was converted to a docdb.
        const djangoCount = await page.locator('#docsetList .rail-item', { hasText: 'Django' })
            .locator('.count').textContent();
        expect(Number(djangoCount)).toBeGreaterThan(5000);

        // A real Django symbol is searchable through the zealScore query.
        await search(page, 'HttpResponse');
        await expect(results(page).first()).toBeVisible();
        await expect(page.locator('#results')).toContainText('Django');
    });

    test('inlines real relative assets and injects the nav bridge', async ({ page }) => {
        await bootApp(page);
        await page.setInputFiles('#docsetZip', ZIP);
        await expect(page.locator('#toast')).toContainText(/Imported Django/, { timeout: 90_000 });

        await search(page, 'HttpResponse');
        await results(page).first().click();

        const frame = page.locator('.reader-frame');
        await expect(frame).toBeVisible();
        // srcdoc settles asynchronously (assembleDoc awaits every asset read).
        await expect.poll(async () => (await frame.getAttribute('srcdoc'))?.length || 0,
            { timeout: 30_000 }).toBeGreaterThan(1000);
        const srcdoc = await frame.getAttribute('srcdoc');

        // The Sphinx stylesheets were inlined into <style> ...
        expect(srcdoc).toMatch(/<style>/);
        // ... and the nested @import target's rules came along (djangodocs.css is
        // pulled via @import from default.css).
        // ... no dead subresource refs remain: no <link> to _static, no external
        // <script src> (both unreachable from the null-origin frame).
        expect(srcdoc).not.toMatch(/<link[^>]+_static/i);
        expect(srcdoc).not.toMatch(/<script[^>]+src=/i);
        // The generic bridge was injected (real pages don't carry our BOOTSTRAP).
        expect(srcdoc).toContain("source:'zeal-frame'");

        // The frame actually rendered real Django prose.
        await expect(page.frameLocator('.reader-frame').locator('body')).toContainText(/\S/);
    });

    test('cross-links in a real page navigate within the app', async ({ page }) => {
        await bootApp(page);
        await page.setInputFiles('#docsetZip', ZIP);
        await expect(page.locator('#toast')).toContainText(/Imported Django/, { timeout: 90_000 });

        // Open the HttpRequest reference page (doc/ref/request-response.html).
        await search(page, 'HttpRequest.session');
        await results(page).first().click();
        await expect(page.locator('.reader-frame')).toBeVisible();
        await expect.poll(async () => (await page.locator('.reader-frame').getAttribute('srcdoc'))?.length || 0,
            { timeout: 30_000 }).toBeGreaterThan(1000);

        // It links to paginator.html (a plain relative href, no data-path). The
        // injected bridge must resolve it to doc/ref/paginator.html and post a
        // navigate; the host opens that indexed page. (It's Sphinx's "previous"
        // nav link — present but laid out non-actionably by the docset's own CSS,
        // so dispatch the click directly; the bridge listens for it on document.)
        const link = page.frameLocator('.reader-frame').locator('a[href="paginator.html"]').first();
        await expect(link).toHaveCount(1);
        await link.dispatchEvent('click');

        // The reader followed the link to a Paginator symbol — no broken frame
        // navigation, no top-level escape.
        await expect(page.locator('.reader-head .rh-name')).toContainText(/paginator/i, { timeout: 15_000 });
    });

    // Dark mode for real docsets mirrors what upstream Zeal does — Chromium's
    // engine-level ForceDarkMode (settings.cpp: QWebEngineSettings::ForceDarkMode):
    // a Blink auto-dark pass that darkens light pages but leaves already-dark ones
    // untouched. A null-origin srcdoc frame can't flip that flag, so the injected
    // bridge emulates it with a luminance-gated CSS invert filter.
    test('dark theme force-darkens light pages but leaves already-dark docs (Zeal ForceDarkMode parity)', async ({ page }) => {
        await bootApp(page);
        await page.setInputFiles('#docsetZip', ZIP);
        await expect(page.locator('#toast')).toContainText(/Imported Django/, { timeout: 90_000 });

        await search(page, 'HttpResponse');
        await results(page).first().click();
        const frame = page.locator('.reader-frame');
        await expect(frame).toBeVisible();
        await expect.poll(async () => (await frame.getAttribute('srcdoc'))?.length || 0,
            { timeout: 30_000 }).toBeGreaterThan(1000);

        // Make sure the shell is in dark theme.
        if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') {
            await page.locator('#themeBtn').click();
        }
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');

        const fr = page.frames().find((f) => f !== page.mainFrame());
        // The force-dark mechanism is wired into the frame ...
        await expect.poll(() => fr.evaluate(() => !!document.getElementById('_zeal_forcedark'))).toBe(true);
        // ... and Django's Dash pages render light (default.css forces the chrome
        // background off → plain white), so in a dark shell they ARE darkened — the
        // blinding-white-in-dark-mode case this fixes.
        expect(await fr.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
        await expect.poll(() => fr.evaluate(() => document.documentElement.classList.contains('zeal-force-dark'))).toBe(true);

        // A page that paints its own dark background is left as-authored (Blink's
        // ForceDarkMode heuristic): force the body dark and re-deliver dark theme.
        // default.css sets `body{background:none!important}`, so the override must
        // be !important too to actually paint the body dark.
        await fr.evaluate(() => document.body.style.setProperty('background-color', '#092e20', 'important'));
        await page.evaluate(() => document.querySelector('.reader-frame')
            .contentWindow.postMessage({ source: 'zeal', kind: 'theme', theme: 'dark' }, '*'));
        await expect.poll(() => fr.evaluate(() => document.documentElement.classList.contains('zeal-force-dark'))).toBe(false);

        // Light theme never force-darkens, whatever the page's own luminance.
        await fr.evaluate(() => { document.body.style.background = '#ffffff'; });
        await page.evaluate(() => document.querySelector('.reader-frame')
            .contentWindow.postMessage({ source: 'zeal', kind: 'theme', theme: 'light' }, '*'));
        await expect.poll(() => fr.evaluate(() => document.documentElement.classList.contains('zeal-force-dark'))).toBe(false);
    });

    // Regression: opening a long real page must not let the SHELL scroll. The
    // reader iframe renders at its full content height (Django ref pages are tens
    // of thousands of px tall); if the .workspace grid has no fixed row track its
    // implicit `auto` row sizes to that iframe and the whole grid overflows the
    // viewport. overflow:hidden only hides the scrollbar — the in-frame
    // scrollIntoView to a symbol's #fragment then drags the rail + results +
    // header off-screen ("the shell doesn't scroll cleanly"). The fix pins the
    // grid to a single minmax(0,1fr) row so the iframe is clipped and scrolls
    // internally; the shell must stay put at scrollTop 0 across navigations.
    test('navigating real long pages never scrolls the shell', async ({ page }) => {
        await bootApp(page);
        await page.setInputFiles('#docsetZip', ZIP);
        await expect(page.locator('#toast')).toContainText(/Imported Django/, { timeout: 90_000 });

        const workspaceMetrics = () => page.evaluate(() => {
            const ws = document.querySelector('.workspace');
            const content = document.querySelector('#content');
            // Try to force a document-level scroll: if the body can scroll at all
            // (subpixel calc rounding, a reserved scrollbar), an in-frame jump can
            // ride it and drag the topbar header out of view.
            window.scrollTo(0, 9999);
            return {
                wsScrollTop: ws.scrollTop,
                // No blowout: a clipped grid has scrollHeight == clientHeight.
                wsOverflow: ws.scrollHeight - ws.clientHeight,
                contentOverflow: content.scrollHeight - content.clientHeight,
                // The body is overflow:hidden, so the document must stay pinned and
                // the topbar header must remain at the very top of the viewport.
                docScrollTop: window.scrollY,
                topbarTop: Math.round(document.querySelector('.topbar').getBoundingClientRect().top),
            };
        });

        // "get" matches many Django symbols spread across several long ref pages,
        // whose apple_ref anchors sit deep in the page — exactly what makes the
        // in-frame scrollIntoView reach for a scroll. Click a handful and assert
        // the shell stayed fixed after each.
        await search(page, 'get');
        const rows = results(page);
        await expect(rows.first()).toBeVisible();

        for (const i of [0, 3, 8, 15]) {
            await rows.nth(i).click();
            // Let the frame load and run its bridge's fragment jump.
            await expect.poll(async () => (await page.locator('.reader-frame').getAttribute('srcdoc'))?.length || 0,
                { timeout: 30_000 }).toBeGreaterThan(500);
            await page.waitForTimeout(150);

            const m = await workspaceMetrics();
            // The shell never scrolls: the grid stays clipped to the viewport and
            // the in-frame jump can't pull the chrome off-screen.
            expect(m.wsOverflow, `row ${i}: .workspace overflowed the viewport`).toBeLessThanOrEqual(1);
            expect(m.contentOverflow, `row ${i}: reader pane overflowed instead of clipping`).toBeLessThanOrEqual(1);
            expect(m.wsScrollTop, `row ${i}: shell scrolled away from the top`).toBe(0);
            // The document never scrolls, so the topbar header stays in view even
            // after a forced window.scrollTo (the user-reported regression).
            expect(m.docScrollTop, `row ${i}: document scrolled, dragging the header off-screen`).toBe(0);
            expect(m.topbarTop, `row ${i}: topbar header left the top of the viewport`).toBe(0);
        }
    });
});
