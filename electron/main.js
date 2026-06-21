// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later

// Electron main process (SPEC §10, M7).
//
// Runs the EXISTING web core (../web) as a desktop app and adds the three
// things the pure PWA cannot: CORS-free docset feed download (feeds.js), a
// system tray, and an OPTIONAL global hotkey (off by default — SPEC §1 says the
// hotkey is de-prioritised).
//
// ---------------------------------------------------------------------------
// Renderer-loading / secure-context decision
// ---------------------------------------------------------------------------
// The web core relies on OPFS + a Service Worker (SPEC §8). Both require a
// *secure context*. `file://` is NOT a secure context for Service Workers and
// gives an opaque origin with no usable storage partition — it would break the
// PWA's storage/serving layer. So instead of `file://` we register a custom
// standard scheme `app://` (privileged: secure + supportsFetchAPI +
// serviceWorkers + standard), and serve BOTH the app shell and the installed
// docset files from it:
//
//   app://zeal/index.html              -> ../web/index.html     (the renderer)
//   app://zeal/<...>                   -> ../web/<...>          (app assets + the
//                                         bundled docsets/ seed manifest)
//   app://zeal/zeal-download/<Name>.docset/... -> userData/docsets/... (native dl,
//                                         reserved for a future serve-from-disk path)
//
// Serving docsets under the same secure origin is the Electron analogue of
// Zeal's local HttpServer mount (httpserver.h) and of the PWA's Service Worker
// (SPEC §8.2): a single prefix->path mount with case-sensitive-by-default path
// resolution and a path-traversal guard. The renderer is unchanged — it just
// points its reader <iframe> at app:// URLs instead of the dev server, exactly
// as it would point at SW-served URLs in the PWA.
//
// (A loopback http://127.0.0.1:<port> server is the alternative and also yields
// a secure context; we choose app:// to avoid binding a port, to avoid Chromium
// restricted-port pitfalls that Zeal's main.cpp documents, and to keep the
// origin stable/private. The trade-off is recorded in README.md.)

'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, protocol, net, shell } =
  require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const feeds = require('./feeds');

const WEB_DIR = path.resolve(__dirname, '..', 'web');
const APP_SCHEME = 'app';
const APP_HOST = 'zeal';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const INDEX_URL = `${APP_ORIGIN}/index.html`;

let mainWindow = null;
let tray = null;
let globalHotkeyEnabled = false; // default OFF (SPEC §1).
let isQuitting = false;

// Tell Chromium the custom scheme is privileged BEFORE app is ready. This is
// what makes app:// a secure context with OPFS / Service Worker support.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      // The web core registers a Service Worker (sw.js) for offline shell +
      // OPFS docset serving (SPEC §8). Custom schemes do NOT allow workers
      // unless this is set — without it register() fails and the app silently
      // drops to the dev-server fallback. (The header comment above always
      // assumed this; the flag was missing.)
      allowServiceWorkers: true,
    },
  },
]);

// ---------------------------------------------------------------------------
// app:// handler — maps URLs to files on disk, with a traversal guard.
// ---------------------------------------------------------------------------
function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    if (url.host !== APP_HOST) {
      return new Response('Not found', { status: 404 });
    }

    // Decode + normalise the request path.
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';

    // Mounts:
    //   /zeal-download/*  -> userData docsets dir (native-downloaded bundles)
    //   everything else   -> web/  (the app shell AND web/docsets, the bundled
    //                        seed manifest the web core fetches at ./docsets/).
    // NOTE: the web core seeds from ./docsets/ (web/docsets) and serves runtime
    // docset files from OPFS via the SW (/zeal-docset/). The in-app catalog
    // downloads feeds through the renderer bridge (window.zealNative.fetchUrl) into
    // OPFS, so the native userData download dir is NOT read today; the /zeal-download
    // mount is kept (not /docsets, which would shadow the bundled seed) as a stable
    // secure-origin path reserved for a future serve-downloaded-docsets-from-disk mode.
    let baseDir;
    let subPath;
    if (rel === '/zeal-download' || rel.startsWith('/zeal-download/')) {
      baseDir = feeds.docsetsDir();
      subPath = rel.slice('/zeal-download'.length).replace(/^\/+/, '');
    } else {
      baseDir = WEB_DIR;
      subPath = rel.replace(/^\/+/, '');
    }

    const baseResolved = path.resolve(baseDir);
    const target = path.resolve(baseResolved, subPath);

    // Path-traversal guard (httpserver.h / extractor.cpp:137-144 analogue).
    if (target !== baseResolved && !target.startsWith(baseResolved + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }

    // net.fetch over file:// serves the bytes with correct streaming + MIME.
    return net.fetch(pathToFileURL(target).toString());
  });
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Zeal',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Secure defaults — the renderer is treated as untrusted (it renders
      // third-party docset HTML, SPEC §7 security note).
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      // No remote module (removed in modern Electron; explicit for clarity).
    },
  });

  mainWindow.loadURL(INDEX_URL);

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Lock down navigation: the app may only navigate within app://zeal.
  // Anything external opens in the user's default browser.
  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    if (!navUrl.startsWith(APP_ORIGIN + '/')) {
      event.preventDefault();
      void shell.openExternal(navUrl);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_ORIGIN + '/')) {
      return { action: 'allow' };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  // Block attaching arbitrary preload scripts to webContents we don't control.
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  // Close-to-tray: closing the window hides it; quit happens from the tray.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showWindow() {
  if (mainWindow === null) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------
function createTray() {
  // A tray icon image would normally be bundled under ./assets. We construct a
  // tray with no image path gracefully: Electron shows a default placeholder on
  // platforms that allow it. (Packaging a real icon is a build-time TODO.)
  try {
    tray = new Tray(path.join(__dirname, 'assets', 'trayTemplate.png'));
  } catch {
    // Fall back to an empty native image so scaffolding still runs.
    const { nativeImage } = require('electron');
    tray = new Tray(nativeImage.createEmpty());
  }

  tray.setToolTip('Zeal — offline docs');
  rebuildTrayMenu();
  tray.on('click', showWindow);
}

function rebuildTrayMenu() {
  if (tray === null) return;
  const menu = Menu.buildFromTemplate([
    { label: 'Show Zeal', click: showWindow },
    { type: 'separator' },
    {
      label: 'Global hotkey (focus search)',
      type: 'checkbox',
      checked: globalHotkeyEnabled,
      click: (item) => setGlobalHotkey(item.checked),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

// ---------------------------------------------------------------------------
// Optional global hotkey — OFF by default (SPEC §1).
// ---------------------------------------------------------------------------
const HOTKEY_ACCELERATOR = 'CommandOrControl+Shift+Space';

function setGlobalHotkey(enabled) {
  globalHotkeyEnabled = Boolean(enabled);
  globalShortcut.unregisterAll();
  if (globalHotkeyEnabled) {
    const ok = globalShortcut.register(HOTKEY_ACCELERATOR, () => {
      showWindow();
      // Ask the renderer to focus its search box (the web core listens for this).
      if (mainWindow) mainWindow.webContents.send('zeal:focus-search');
    });
    if (!ok) {
      globalHotkeyEnabled = false;
    }
  }
  rebuildTrayMenu();
  return globalHotkeyEnabled;
}

// ---------------------------------------------------------------------------
// IPC — all renderer-reachable surface. Inputs are validated.
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('zeal:download-docset', async (event, feedUrlOrName) => {
    assertTrustedSender(event);
    if (typeof feedUrlOrName !== 'string' || feedUrlOrName.trim() === '') {
      throw new Error('downloadDocset requires a non-empty feed URL.');
    }
    const wc = event.sender;
    const onProgress = (payload) => {
      if (!wc.isDestroyed()) wc.send('zeal:download-progress', payload);
    };
    // feeds.downloadDocset validates the URL/protocol itself.
    return feeds.downloadDocset(feedUrlOrName, onProgress);
  });

  // CORS-free fetch for the renderer's acquisition pipeline. The web core's
  // feeds.mjs does feed-parse + archive-extract + OPFS install entirely in the
  // renderer and accepts a `fetchImpl`; the ONLY thing it can't do in a browser
  // is the cross-origin fetch (kapeli + mirrors send no CORS headers). The main
  // process has no such constraint, so we expose a thin byte pipe here and the
  // renderer wires it in as that fetchImpl — reusing the exact same install path
  // (collectFromFiles → docpack → OPFS → SW serving) as FS-import and the PWA.
  // Gated by assertTrustedSender (our own app:// frame only) + an http(s) guard.
  ipcMain.handle('zeal:fetch-url', async (event, url) => {
    assertTrustedSender(event);
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('fetch-url requires an http(s) URL.');
    }
    const res = await net.fetch(url, { redirect: 'follow' });
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.ok,
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      contentLength: Number(res.headers.get('content-length') || bytes.byteLength),
      bytes, // structured-clones to a Uint8Array in the renderer
    };
  });

  ipcMain.handle('zeal:list-feeds', async (event) => {
    assertTrustedSender(event);
    return feeds.listFeeds();
  });

  ipcMain.handle('zeal:docsets-dir', async (event) => {
    assertTrustedSender(event);
    return feeds.docsetsDir();
  });

  ipcMain.handle('zeal:set-global-hotkey', async (event, enabled) => {
    assertTrustedSender(event);
    return setGlobalHotkey(Boolean(enabled));
  });
}

// Only accept IPC from our own app:// origin (defence in depth).
function assertTrustedSender(event) {
  const url = event.senderFrame && event.senderFrame.url ? event.senderFrame.url : '';
  if (!url.startsWith(APP_ORIGIN + '/')) {
    throw new Error('IPC rejected: untrusted sender origin.');
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    // Docsets live in userData/docsets — see the shared-layout contract in
    // feeds.js. Set it before registering the app:// handler (which mounts it).
    feeds.setDocsetsDir(path.join(app.getPath('userData'), 'docsets'));

    registerAppProtocol();
    registerIpc();
    createWindow();
    createTray();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else showWindow();
    });
  });

  // Keep running in the tray when all windows are closed (desktop-native feel).
  app.on('window-all-closed', () => {
    // Do not quit on non-darwin: the tray keeps the app alive. Quit is explicit.
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
