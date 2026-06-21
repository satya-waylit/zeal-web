// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Electron desktop-shell smoke test (SPEC §10, M7) — OPT-IN.
//
// Unlike the rest of the suite (headless Chromium against the dev server), this
// launches the REAL Electron app via Playwright's _electron driver and drives the
// same web core running under the app:// origin. It proves the two things the
// shell adds over the PWA actually work end-to-end:
//   1. Boot: the app:// scheme is a secure context, the Service Worker registers
//      (needs `allowServiceWorkers` in registerSchemesAsPrivileged), OPFS seeds
//      the bundled docsets, and the registry goes live (#q enabled).
//   2. CORS-free feed download: window.zealNative.fetchUrl (preload → main net.fetch)
//      is wired into the renderer's acquisition pipeline as a fetchImpl, so the
//      in-app catalog installs a feed with NO CORS proxy. We point it at a loopback
//      server (main's net.fetch can reach 127.0.0.1 with no network egress), so the
//      whole feed → archive → extract → OPFS → live-search path runs for real.
//
// It is OPT-IN because it needs (a) the Electron binary downloaded under
// electron/node_modules and (b) a display. Run it with:
//   ELECTRON_SMOKE=1 xvfb-run -a ./node_modules/.bin/playwright test electron-smoke
// Without ELECTRON_SMOKE (or without the binary) it skips cleanly — exactly how
// real-docset.spec.mjs skips when its fixture is absent.

import { test, expect, _electron as electron } from '@playwright/test';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const ELECTRON_DIR = join(here, '..', '..', 'electron');
const ELECTRON_BIN = join(ELECTRON_DIR, 'node_modules', 'electron', 'dist', 'electron');
const TGZ = join(here, 'fixtures', 'Feed.docset.tgz');

const RUN = Boolean(process.env.ELECTRON_SMOKE) && existsSync(ELECTRON_BIN) && existsSync(TGZ);

test.describe('Electron desktop shell', () => {
    test.skip(!RUN,
        'opt-in: set ELECTRON_SMOKE=1, run under a display (xvfb-run), with the Electron binary downloaded');
    // Electron boot + an extract + an OPFS install is slower than a page test.
    test.setTimeout(90_000);

    let app, server, userDataDir;

    test.afterEach(async () => {
        if (app) { await app.close().catch(() => {}); app = null; }
        if (server) { await new Promise((r) => server.close(r)); server = null; }
        if (userDataDir) { rmSync(userDataDir, { recursive: true, force: true }); userDataDir = null; }
    });

    async function launch() {
        // Fresh userData each run → clean OPFS, so the seed path + counts are
        // deterministic (3 bundled docsets, then +1 after the feed install).
        userDataDir = mkdtempSync(join(tmpdir(), 'zeal-el-smoke-'));
        app = await electron.launch({
            executablePath: ELECTRON_BIN,
            cwd: ELECTRON_DIR,
            args: ['.', '--no-sandbox', `--user-data-dir=${userDataDir}`],
        });
        const win = await app.firstWindow();
        await win.waitForLoadState('domcontentloaded');
        return win;
    }

    test('boots the web core under app:// with the SW + OPFS backend live', async () => {
        const win = await launch();

        expect(win.url()).toBe('app://zeal/index.html');
        // The "app is live" signal the PWA suite uses: #q enabled once the
        // registry is built — here that required the SW to register on app://.
        await expect(win.locator('#q')).toBeEnabled({ timeout: 30_000 });
        await expect(win.locator('#dbstat')).toContainText(/· 3 docsets ·/);

        const ctx = await win.evaluate(async () => ({
            secure: isSecureContext,
            origin: location.origin,
            controller: !!navigator.serviceWorker?.controller,
            isElectron: !!window.zealNative?.isElectron,
            hasFetchUrl: typeof window.zealNative?.fetchUrl === 'function',
        }));
        expect(ctx).toMatchObject({
            secure: true,
            origin: 'app://zeal',
            controller: true,     // SW controls the page → OPFS serving is live
            isElectron: true,
            hasFetchUrl: true,    // the bridge the renderer wires as fetchImpl
        });
    });

    test('installs a feed with no CORS proxy via the native bridge', async () => {
        const win = await launch();
        await expect(win.locator('#q')).toBeEnabled({ timeout: 30_000 });
        await expect(win.locator('#docsetList .rail-item')).toHaveCount(3);

        // Loopback feed + archive. No CORS headers needed: the fetch happens in
        // the main process (net.fetch), which is exactly what we're exercising.
        server = createServer((req, res) => {
            if (req.url === '/Feed.xml') {
                const archive = `http://127.0.0.1:${server.address().port}/Feed.tgz`;
                res.writeHead(200, { 'content-type': 'application/xml' });
                res.end(`<entry><name>Feed Docs</name><version>1.0</version><url>${archive}</url></entry>`);
            } else if (req.url === '/Feed.tgz') {
                const body = readFileSync(TGZ);
                res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': body.length });
                res.end(body);
            } else {
                res.writeHead(404); res.end('not found');
            }
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const feedUrl = `http://127.0.0.1:${server.address().port}/Feed.xml`;

        // The catalog must NOT offer the CORS-proxy setting in Electron.
        await win.locator('#getDocsets').click();
        await expect(win.locator('#catalog')).toBeVisible();
        await expect(win.locator('#catProxy')).toHaveCount(0);
        await expect(win.locator('#catalog .cat-note')).toContainText(/download directly/i);

        // Paste the loopback feed and install — the WHOLE native path runs.
        await win.locator('#catUrl').fill(feedUrl);
        await win.locator('#catalog [data-act="add-url"]').click();
        await expect(win.locator('#toast')).toContainText(/Imported Feed Docs/, { timeout: 45_000 });

        // It landed in OPFS, merged into the registry, and is searchable.
        await expect(win.locator('#docsetList .rail-item')).toHaveCount(4);
        await win.locator('#q').fill('zealFeedWidget');
        await expect(win.locator('#results .result').first().locator('.name'))
            .toContainText(/zealFeedWidget/i, { timeout: 15_000 });
    });
});
