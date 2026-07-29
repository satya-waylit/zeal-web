// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The offline shell, tested with the origin ACTUALLY GONE. Every other spec runs
// against a live server, so a shell asset missing from the Service Worker's
// precache list (sw.js SHELL) stays invisible: on the very first visit app.js's
// whole module graph is fetched BEFORE the SW controls the page — app.js is what
// registers it — so anything not precached never enters the cache at all. The
// next load without a server then 504s ("Offline and not cached") and the app
// hangs at "loading…". That is exactly how `tarix.mjs` and `vendor/indexed-tar.mjs`
// went missing from SHELL, and it is what this spec locks down (SPEC §8.3).
//
// Shape: boot against a private server on its own port, wait for the background
// document seed to finish (offline-ready), kill the server, then reload and drive
// the real app — boot, search, read a docset page out of OPFS.
//
// It runs on its own port so killing the server cannot disturb the suite's shared
// webServer, and in its own browser context so OPFS/cache state is isolated.

import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { search, results } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
// Not the suite's PORT (8084): this server gets killed mid-test.
const PORT = Number(process.env.OFFLINE_PORT || 8097);
const ORIGIN = `http://localhost:${PORT}`;

// Seeding ~8 MB of documents into OPFS and then re-booting twice needs more than
// the suite's default 30s.
test.setTimeout(150_000);

const alive = () => fetch(ORIGIN).then(() => true).catch(() => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for `probe` to return `want`, polling. Returns false on timeout.
async function until(probe, want, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if ((await probe()) === want) return true;
        await sleep(200);
    }
    return false;
}

async function startServer() {
    const child = spawn('node', ['web/tests/server.mjs', String(PORT)],
        { cwd: REPO, stdio: 'ignore' });
    if (!(await until(alive, true))) throw new Error(`test server never came up on ${PORT}`);
    return child;
}

async function stopServer(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    if (!(await until(alive, false))) throw new Error(`test server on ${PORT} would not die`);
}

test('boots, searches and reads with the origin gone (no server)', async ({ browser }) => {
    let server = await startServer();
    const context = await browser.newContext({ baseURL: ORIGIN });
    try {
        const page = await context.newPage();

        // ── Phase 1: server up. Boot, then wait for the document seed to report
        // itself offline-ready (app.js logs it when seedDocuments resolves).
        const offlineReady = new Promise((resolve) => {
            page.on('console', (m) => {
                if (m.text().includes('document seed complete')) resolve(true);
            });
        });
        await page.goto('/');
        await expect(page.locator('#q')).toBeEnabled({ timeout: 30_000 });
        expect(await Promise.race([offlineReady, sleep(90_000)]),
            'background document seed should complete').toBe(true);

        // ── Kill it. From here on there is nothing listening on the port.
        await stopServer(server);
        expect(await alive(), 'server must be down before the offline reload').toBe(false);

        // Anything the SW cannot serve from cache/OPFS now comes back 504 ("Offline
        // and not cached") — collect those, they name the missing shell asset.
        const uncached = [];
        const pageErrors = [];
        page.on('response', (r) => { if (r.status() === 504) uncached.push(r.url()); });
        page.on('pageerror', (e) => pageErrors.push(String(e)));

        // ── Phase 2: a full reload, served entirely from the shell cache + OPFS.
        await page.goto('/');
        // On failure the useful fact is WHICH asset 504'd, not that #q stayed
        // disabled — a missing shell asset breaks app.js's import graph, so the app
        // never boots and the assertion below would otherwise just time out mute.
        try {
            await expect(page.locator('#q')).toBeEnabled({ timeout: 30_000 });
        } catch (e) {
            throw new Error(`offline boot failed. Uncached (504) requests — add these to `
                + `sw.js SHELL:\n  ${uncached.join('\n  ') || '(none)'}\n`
                + `page errors:\n  ${pageErrors.join('\n  ') || '(none)'}\n\n${e.message}`);
        }
        await expect(page.locator('#dbstat'))
            .toHaveText(/[\d,]+ symbols · \d+ docsets? · offline/);
        await expect(page.locator('#docsetList .rail-item')).toHaveCount(3);

        // The SW is what served that shell.
        expect(await page.evaluate(async () => {
            await navigator.serviceWorker.ready;
            return Boolean(navigator.serviceWorker.controller);
        })).toBe(true);

        // Search: sqlite-wasm + zealScore over the .dsidx read back out of OPFS.
        await search(page, 'printf');
        await expect(results(page).first()).toBeVisible();

        // Read: the docset's real HTML, served from OPFS by the SW.
        await results(page).first().click();
        await expect(page.frameLocator('.reader-frame').locator('body')).toContainText(/\S/);

        // No degraded/fatal banner, no missing shell asset, no boot error.
        await expect(page.locator('#banners')).toBeEmpty();
        // favicon.ico is browser-initiated and not part of the shell (index.html
        // declares its own icons), so it is not a shell-cache miss.
        expect(uncached.filter((u) => !u.endsWith('/favicon.ico')),
            'shell assets missing from sw.js SHELL').toEqual([]);
        expect(pageErrors).toEqual([]);
    } finally {
        await context.close();
        await stopServer(server).catch(() => {});
    }
});
