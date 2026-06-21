<!-- Copyright (C) Oleg Shparber, et al. <https://zealdocs.org> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Zeal Web — Electron wrapper (M7)

This directory wraps the **existing web core** (`../web`) in Electron. It does
not fork or reimplement the app: the same `index.html` / `app.js` / search core
that ship as the PWA (SPEC §8, the *primary* target) run here unchanged. The
shell only adds what a browser PWA cannot do (SPEC §10).

## What Electron adds (and only this)

| Capability | Why the PWA can't | Where |
|---|---|---|
| **CORS-free feed download + extract** | Feed/archive servers don't send permissive CORS headers, so renderer `fetch()` is blocked (SPEC §9.2) | `feeds.js`, run in the main process |
| **System tray** (show / quit / hotkey toggle) | No web API for an OS tray | `main.js` `createTray()` |
| **Optional global hotkey** | No web API for a system-wide shortcut | `main.js` `setGlobalHotkey()` — **off by default** (SPEC §1: hotkey de-prioritised) |

The PWA's own install path (File System Access import into OPFS, SPEC §9.1)
still works inside Electron too; feed download is the *added* path for users who
want desktop-native acquisition.

## How to run

```sh
cd electron
npm install      # pulls electron + tar (network required; declared, not vendored)
npm start        # launches the app (electron .)
```

On a headless box, run under a virtual display (the GTK/X11 runtime libs Electron
links must be present — e.g. `libgtk-3-0`, `libgdk-pixbuf-2.0-0`, `libnss3`):

```sh
xvfb-run -a npm start
```

Static check without installing anything:

```sh
npm run check    # node --check on main.js, preload.js, feeds.js
```

### Automated smoke test

`web/tests/electron-smoke.spec.mjs` launches the real app via Playwright's
`_electron` driver and asserts it boots under `app://` (SW + OPFS live) **and**
that the in-app catalog installs a feed with no CORS proxy through the native
bridge (pointed at a loopback server). It is **opt-in** — it skips unless the
Electron binary is present and `ELECTRON_SMOKE` is set:

```sh
ELECTRON_SMOKE=1 xvfb-run -a ./node_modules/.bin/playwright test electron-smoke
```

> First actually run end-to-end in M11-era follow-up. Doing so surfaced and fixed
> two scaffold bugs: the `app://` scheme was missing `allowServiceWorkers` (so the
> SW silently failed and the app dropped to the dev-server fallback), and the
> `/docsets/` mount shadowed the web core's bundled seed (moved to
> `/zeal-download/`, see below). The renderer↔main feed-download bridge is now
> wired (see *Download / extract flow*).

## Renderer-loading / secure-context decision

The web core depends on **OPFS** and a **Service Worker** (SPEC §8). Both
require a **secure context**, and `file://` is not one for Service Workers (and
gives an opaque origin with no usable storage partition). So we do **not** load
the renderer over `file://`.

Instead, `main.js` registers a custom **`app://` standard scheme** as privileged
(`secure: true`, `supportFetchAPI`, `standard`, `stream`) before `app` is ready,
and serves everything from one stable secure origin `app://zeal`:

```
app://zeal/index.html                      -> ../web/index.html   (renderer)
app://zeal/<asset>                          -> ../web/<asset>      (app shell)
app://zeal/docsets/index.json              -> ../web/docsets/...   (bundled seed)
app://zeal/zeal-download/<Name>.docset/... -> userData/docsets/... (native dl)
```

The `/docsets/` path serves the web core's **bundled** seed (the `web/docsets`
manifest + `.dsidx` it copies into OPFS on first run); native downloads live
under the distinct `/zeal-download/` prefix so they don't shadow it. Runtime
docset files are served from OPFS by the Service Worker (`/zeal-docset/`), same
as the PWA — so today the renderer installs feed downloads into OPFS via the
native fetch bridge, and the `/zeal-download/` mount is reserved for a future
serve-from-disk path.

Serving docset files under the **same secure origin** is the Electron analogue
of Zeal's local `HttpServer` mount (`zeal/src/libs/core/httpserver.h`: a
prefix→path mount with a traversal-safe path resolver) and of the PWA's Service
Worker (SPEC §8.2). The reader `<iframe>` points at `app://` URLs exactly as it
would point at SW-served URLs in the PWA — the renderer is unchanged.

**Alternative considered:** an in-process loopback server
(`http://127.0.0.1:<port>`) also yields a secure context. We chose `app://` to
avoid binding a port, to sidestep the Chromium restricted-port pitfalls Zeal's
`main.cpp` documents, and to keep a stable private origin. The loopback option
remains a drop-in swap behind the same mount contract.

## Shared docset-bundle layout contract (registry M3 + OPFS M4)

Both shells agree on one on-disk/in-OPFS layout — a Dash bundle (SPEC §4):

```
<Name>.docset/
  meta.json                              # written post-install (mirrors DocsetMetadata::save)
  Contents/Resources/
    docSet.dsidx                          # the SQLite index
    Documents/                            # the HTML/CSS/JS, keyed by searchIndex.path
```

- **Electron** writes this tree into `userData/docsets/<Name>.docset/`
  (`feeds.js`), then exposes it at `app://zeal/docsets/...`.
- **PWA** persists the identical tree in **OPFS** (SPEC §8.1) and serves it via
  the Service Worker.

Because the layout is identical, the registry/loader resolves a page the same
way in both: open `…/Resources/docSet.dsidx`, then fetch
`…/Resources/Documents/<searchIndex.path>`. A docset installed by either shell
is readable by the same renderer code. (Migrating files between the Electron
directory and OPFS is a straight tree copy — no transform.)

## Feed format (replicated from `docsetmetadata.cpp`)

`feeds.js` parses both feed shapes Zeal supports, citing the C++ source:

- **JSON manifest** — `DocsetMetadata(const QJsonObject&)`,
  `docsetmetadata.cpp:17–58`: `name`, `title`, `aliases`, `versions`,
  `revision` (string→int), `size` (int64), **`tarix`** (bool), **`feed_url`**,
  `urls[]`, `extra`.
- **Dash XML feed** — `fromDashFeed`, `docsetmetadata.cpp:184–230`: `<name>`,
  `<version>`, `<url>`; name defaults to the feed file name minus `.xml`.

`latestVersion()` = `versions[0]`; the archive mirror is chosen at random from
`urls` (`docsetmetadata.cpp:174–177`).

## Download / extract flow (IPC)

There are two paths. The **renderer-wired path** is what the in-app catalog uses:

- `zealNative.fetchUrl(url)` → `ipcMain.handle('zeal:fetch-url')` is a thin
  CORS-free byte pipe (main `net.fetch`). The renderer passes it to `feeds.mjs`
  as the `fetchImpl`, so the feed parse + `.tgz` extract + install run **in the
  renderer**, through the SAME `collectFromFiles → docpack → OPFS → SW` pipeline
  as FS-import and the PWA. One storage location (OPFS); the renderer code is
  identical to the PWA except for this one swapped fetch. This is how the catalog
  installs feeds with no CORS proxy.

The **all-in-main path** (`zeal:download-docset`, below) extracts to
`userData/docsets` on disk instead; it predates the renderer wiring and is kept
for a future serve-from-disk mode (the `/zeal-download/` mount), but the catalog
does not currently use it.

1. Renderer calls `zealNative.downloadDocset(feedUrl)` (`preload.js`) →
   `ipcMain.handle('zeal:download-docset')` (`main.js`).
2. `feeds.downloadDocset()`:
   - normalises the URL (handles `dash-feed://`, validates http/https),
   - fetches + parses the feed → metadata,
   - stream-downloads the `.tgz` to a temp file (no CORS in main),
   - extracts with `tar` using **`strip: 1`** (drops the archive's leading dir,
     mirroring `Extractor::extractEntries` root handling,
     `extractor.cpp:128–130`) and a **path-traversal guard**
     (`extractor.cpp:137–144`),
   - writes `meta.json` (mirrors `DocsetMetadata::save`),
   - verifies `Contents/Resources/docSet.dsidx` exists.
3. Byte-level progress is emitted throughout and forwarded over IPC
   (`zeal:download-progress`) to `zealNative.onDownloadProgress(cb)`.

## Security posture

`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, no remote
module, no `webviewTag`. Navigation is locked to `app://zeal` (external links
open in the system browser). IPC handlers validate inputs and reject senders
whose frame origin isn't `app://zeal`. The renderer's only privileged surface is
the small `zealNative` bridge in `preload.js`. `zeal:fetch-url` (the CORS-free
pipe) is gated the same way and restricted to `http(s)` URLs — same fetch reach
as `zeal:download-docset`, no new exposure beyond the renderer requesting feed +
archive URLs the user chose.

## Stubbed vs real

- **Real:** the `app://` secure-origin serving + mounts, full IPC wiring, tray,
  optional-hotkey toggle, feed parsing (XML + JSON), streaming download, `tar`
  extraction with strip + traversal guard, `meta.json` write, bundle verify,
  installed-docset listing, navigation lockdown, single-instance.
- **Stubbed / TODO:**
  - **tarix partial-extract** (`Extractor::installTarixDocset`,
    `extractor.cpp:44–85`): **implemented in the web core** (`web/tarix.mjs` +
    `web/feeds.mjs`) and used by the in-app catalog, which installs through the
    renderer (`window.zealNative.fetchUrl` → `feeds.mjs` `fetchImpl`) — so a
    `tarix` feed is partial-extracted and served on demand in the desktop app too.
    Only this file's legacy all-in-main `downloadDocset()` (currently unused by the
    catalog) still does a full extract.
  - **Tray icon asset** (`assets/trayTemplate.png`): falls back to an empty
    native image if absent; bundling a real icon is a packaging step.
  - **Renderer-side download UI**: the web core must call `zealNative.*` and
    listen for `zeal:focus-search` — wiring lives in `../web` (owned elsewhere).
