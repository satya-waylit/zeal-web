// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Playwright integration suite for the web spike. Where fuzzy.test.mjs and
// docpack.test.mjs prove the search core in isolation (node), this drives the
// REAL app in a real browser end-to-end: OPFS seeding, the zealScore query over
// sqlite-wasm, the Service-Worker reader, facet filters, keyboard nav, theme
// persistence, and FS-import of a docset. It is the web analogue of an
// integration test-suite — upstream Zeal (C++/Qt) ships only unit tests, so
// there was nothing to port here; this is new, and specific to the web target.
//
// Run:
//   pnpm exec playwright test                 # headless, all specs
//   pnpm exec playwright test --headed        # watch it drive the browser
//   pnpm exec playwright test search          # one spec
//
// The webServer block boots web/tests/server.mjs (a tiny static server) and
// waits for it before the first test; Playwright tears it down at the end.

import { defineConfig, devices } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const PORT = Number(process.env.PORT || 8084);
const BASE_URL = `http://localhost:${PORT}`;

// This platform has no Playwright-published browser builds, but a full Chromium
// is present in the shared cache. Point Playwright at it directly (env override
// wins) instead of the headless-shell it would otherwise look for.
function resolveChromium() {
    if (process.env.PW_CHROMIUM_PATH) return process.env.PW_CHROMIUM_PATH;
    const base = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright');
    if (!existsSync(base)) return undefined;
    const builds = readdirSync(base)
        .filter((d) => d.startsWith('chromium-'))
        .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const b of builds) {
        for (const dir of ['chrome-linux', 'chrome-linux-arm64']) {
            const exe = join(base, b, dir, 'chrome');
            if (existsSync(exe)) return exe;
        }
    }
    return undefined;
}
const CHROMIUM = resolveChromium();

export default defineConfig({
    testDir: './web/tests',
    // Each test gets a fresh browser context (isolated OPFS + localStorage), so the
    // app re-seeds from the server every test — the seed path is part of what we
    // test. Specs that import a docset must not run in parallel against shared
    // origin storage, but isolated contexts make that a non-issue.
    fullyParallel: true,
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
    timeout: 30_000,
    expect: { timeout: 10_000 },

    use: {
        baseURL: BASE_URL,
        trace: 'on-first-retry',
        // Service workers are on by default; OPFS needs the secure context that
        // localhost provides. No special flags required.
    },

    projects: [
        // OPFS + Service Worker + DecompressionStream all work in headless
        // Chromium; the spike targets Chromium-class engines first, so the suite
        // runs there. (Firefox/Safari import via the webkitdirectory fallback —
        // out of scope for this first suite.)
        {
            name: 'chromium',
            use: {
                ...devices['Desktop Chrome'],
                launchOptions: {
                    // Use the full Chromium found in the cache; --no-sandbox is
                    // required to launch Chromium inside this container.
                    ...(CHROMIUM ? { executablePath: CHROMIUM } : {}),
                    args: ['--no-sandbox'],
                },
            },
        },
    ],

    webServer: {
        command: `node web/tests/server.mjs ${PORT}`,
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 20_000,
    },
});
