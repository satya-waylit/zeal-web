<!-- Copyright (c) 2026 Waylit -->
<!-- SPDX-License-Identifier: MIT -->

# Zeal Web — Specification

Status: **build — M0–M8 landed** · the full local-first app is built and verified:
search core + UI (M0–M2), real multi-docset registry incl. the ZDash view path +
sandboxed reader (M3), installable offline PWA with OPFS + Service Worker + local
fonts (M4), docset acquisition — **both** filesystem import (M5) **and** in-app
feed download + catalog with `.tgz` extraction in the browser (M8, §9.2) — plus
**docset lifecycle** (update / remove, M8), the result-preserving search
pre-filter (M6), and an Electron wrapper scaffold (M7). This is no longer a spike;
the architecture is complete. Remaining work is **product**, not architecture —
real-docset breadth, CI, failure UX, accessibility, licensing — tracked in
[ROADMAP.md](./ROADMAP.md). See the roadmap below (§11) for per-milestone status.

## 1. Purpose & motivation

Zeal is a Qt 6 / C++ desktop docset browser whose documentation rendering uses
**QtWebEngine** — a bundled Chromium that snapshots a milestone plus security
backports and structurally lags Chrome stable, with awkward integration into the
rest of Qt. Reported pain: scroll/render jank, high RAM, search/typing lag, and
slow cold startup. Three of the four are downstream of shipping a whole bundled
browser engine inside a native app.

We are **rebuilding the app as a local-first web app.** Docsets are already web
content (HTML/CSS/JS indexed by SQLite), so a browser is the natural runtime. The
spike answered the question that looked hardest — *does the search core port
cleanly?* It does, bit-for-bit (§5). With that de-risked, the build proceeds to
the storage/shell layer (§8) and acquisition (§9).

### Decisions taken (by the user)
- **Global hotkey is not a priority.** Removes the single biggest native-shell
  dependency, so the **pure-PWA path is the primary target.**
- **Shell:** **PWA now, Electron later.** Ship as an installable PWA; add an
  Electron wrapper afterward to recover filesystem download (no CORS), tray, and
  optional hotkey. The same web core runs in both (§10).
- **Acquisition:** **both paths, FS-import first.** Ship File System Access
  import into OPFS first (fully local, no server); add feed download afterward
  (via the Electron shell, or a CORS proxy for the PWA) (§9).
- **UI:** three-pane, Dash-style. The user prefers Dash over devdocs.io.
- **Theme:** light + dark with a toggle (respects OS).

## 2. Goals / non-goals

**Goals**
- Run Zeal's existing docset format (`.dsidx` + HTML `Documents/`) unmodified.
- Preserve fuzzy search ranking behaviour bit-for-bit (the `zealScore` function).
- A fast, keyboard-driven, good-looking three-pane UI that beats the current one.
- Offline-first: no network needed to search or read installed docsets.
- Installable as a PWA; optionally wrappable in a native shell later.

**Non-goals (for now)**
- Global hotkey, system tray, OS-level integration.
- Editing/authoring docsets.
- Exact visual parity with native Qt; we want a *better* UI, not a clone.
- Multi-window management (Zeal's `WindowManager`).

## 3. Architecture

```
┌──────────────────────────────────────────────────────────────┐
│ UI  (three-pane: rail · results · reader)        app.js       │
│  ├─ search box + results list (fuzzy highlight)               │
│  ├─ docset/type facets, keyboard nav, theme                   │
│  └─ reader = <iframe> over HTTP  ← real docset HTML            │
├──────────────────────────────────────────────────────────────┤
│ Search core                                                   │
│  ├─ sqlite-wasm  (the .dsidx, opened read-mostly)             │
│  └─ zealScore UDF = fuzzy.mjs (fzy port)                      │
├──────────────────────────────────────────────────────────────┤
│ Storage / serving                          [BUILT — M4, §8]   │
│  ├─ OPFS: docset files + .dsidx persisted across reloads      │
│  └─ Service Worker: serves docset files from OPFS (host fetch)│
├──────────────────────────────────────────────────────────────┤
│ Acquisition                          [BOTH BUILT — M5/M8]     │
│  ├─ FS-import: pick a .docset folder → copy into OPFS    §9.1 │
│  ├─ feed download + .tgz extract (CORS proxy/Electron)   §9.2 │
│  └─ lifecycle: update (re-download) · remove (OPFS+reg)  §9.3 │
└──────────────────────────────────────────────────────────────┘
```

The seam that makes this work: Zeal already serves docset pages over a **local
HTTP server** (`cpp-httplib`) because Chromium refuses `file://` for some
content. That server maps 1:1 onto a **Service Worker** serving from OPFS in the
PWA, and onto an `app://` secure origin in the Electron shell — both reached
through the registry's single `resolveUrl` indirection, so the renderer is
swappable behind that one seam.

## 4. Data model

A Dash docset is a bundle:

```
Name.docset/Contents/Resources/
  docSet.dsidx      # SQLite index
  Documents/        # the actual HTML/CSS/JS, referenced by searchIndex.path
```

Two index schemas, both handled:
- **Dash:** a `searchIndex(id, name, type, path[, fragment])` table directly.
- **ZDash** (Apple Core Data): normalized `ztoken` / `ztokenmetainformation` /
  `zfilepath` / `ztokentype` tables. The registry creates a `searchIndex` **view**
  over them (a join along the Core Data foreign keys). That `CREATE VIEW` is plain
  SQL and runs on sqlite-wasm unchanged.

### SQLite feature footprint (why the port is safe)
Zeal uses a deliberately small slice of SQLite — all of it core:
- `SELECT … WHERE … ORDER BY … LIMIT`, `LIKE ? ESCAPE '\'`, `COUNT/GROUP BY`,
  `length()`, `COLLATE NOCASE`, `CREATE INDEX/VIEW IF NOT EXISTS`,
  `PRAGMA INDEX_LIST`, `sqlite_master` introspection.
- The SQLite-specific `WHERE score > 0` referencing a SELECT alias.
- **One** user-defined scalar function: `zealScore` (the fuzzy matcher).
- **No** FTS, R-Tree, JSON1, virtual tables, ATTACH, triggers, or loadable
  extensions.

Everything above is present in the official sqlite-wasm amalgamation. The only
custom code is `zealScore`, registered via `db.createFunction`.

## 5. Search core (built & validated)

- **`fuzzy.mjs`** — JS implementation of the **fzy** matcher (John Hawthorn, MIT;
  `match.c`/`match.h`): the DP algorithm, bonuses, backtracking, `hasMatch`
  pre-filter. Case folding is per UTF-16 code unit; full Unicode special-casing is
  the one documented divergence (irrelevant for programming-symbol indexes).
- **`fuzzy.test.mjs`** — replays **72** assertions covering fzy's documented
  properties, including the camelCase and backtracking regressions. Pass.
- **Query** (over the `searchIndex` schema):
  `SELECT name, type, path, zealScore(?, name) AS score FROM searchIndex
   WHERE score > 0 ORDER BY score DESC LIMIT 1000`.
- **Validation:** `search-node.mjs` (native `node:sqlite`) and
  `validate-wasm.mjs` (official `@sqlite.org/sqlite-wasm` 3.53.0) produce
  **byte-identical scores**.

### Performance note (a real caveat)
`zealScore` is called once per row over a full scan. Across the JS↔WASM boundary
that costs ~3–4× native:

| engine | 2021-row scan |
|--------|---------------|
| `node:sqlite` (native UDF) | ~8–12 ms |
| `sqlite-wasm` (JS UDF/row) | ~36–43 ms |

It grows linearly (~1 s for a 50k-symbol docset on the naive path).
**Mitigations** (pick later, not blocking): compile `zealScore` as a C function
*into* a custom sqlite-wasm build (kills the per-row JS callback → native speed);
or `LIKE`-prefilter candidates before fuzzy ranking; or rank a capped candidate
set. Native Zeal does the same full scan — it's only the boundary that hurts.

## 6. UI specification (built)

Layout: three panes — **rail** (docsets + type facets), **results** (search +
list), **reader** (the framed HTML). Topbar carries brand, a search affordance,
symbol count, and the theme toggle. Responsive: collapses to 2 panes < 860px,
1 pane < 640px.

### Design system
- **Type thesis:** platform-native fonts — the **OS mono font** for everything
  that is a code identifier (symbol names, signatures, search field); the **OS UI
  font** for prose/chrome. The mono/sans boundary encodes the code/prose boundary.
  Stacks are native-first with **Noto** as the cross-platform fallback; no web
  fonts are shipped or downloaded.
- **Signature element:** Dash-style **type sigils** (M, ƒ, C, K, P, E, ¶, #, N)
  fused with a **live fuzzy-match highlight** — matched characters illuminate,
  driven by real `zealScore` match positions from `fuzzy.mjs`.
- **Color discipline:** neutral ink + graphite in both themes; chroma enters only
  from content — each docset's real brand hue (Python blue, Rust orange, Qt
  green, JS gold) as its identity dot and selected-row edge, and per-type sigil
  colors. One restrained house indigo for focus/selection. (Deliberately avoids
  the acid-green-on-black dev-tool cliché.)
- **Tokens:** see `web/styles.css` `:root` and `[data-theme="dark"]`.

### Interactions
- Type → debounced (rAF) fuzzy search; results render with highlight + sigil +
  docset dot; latency readout (`14 hits · 3ms`).
- Keyboard: `↑/↓` move (reader follows), `↵` open, `/` or `⌘K` focus search,
  `Esc` clears/blurs.
- Facets: click a docset or type to filter; empty query = browse the full
  in-memory set (so small docsets aren't lost past the `LIMIT`).
- Empty state: inviting welcome with suggested queries + key hints.

## 7. Reader / HTML rendering (built, sandboxed — M3/M4)

- The reader renders the docset's **real HTML page in a `sandbox="allow-scripts"`
  iframe** — `allow-same-origin` withheld, so the page runs in an opaque (null)
  origin and cannot reach the host. The bytes are produced by the host fetching
  the page **through the Service Worker** (served from OPFS — Zeal's `HttpServer`
  analogue, §8) and loaded via `srcdoc` with the page's CSS inlined; the page
  renders in the platform-native font stacks (no fonts are shipped or inlined).
  This is the untrusted-content isolation §7 originally flagged as
  required-before-shipping — now built.
- **Read-time asset inlining (`assembleDoc`).** A null-origin srcdoc frame can
  fetch *nothing*, so the reader inlines every same-bundle subresource a page
  references before handing it over: all `<link>` stylesheets and their nested
  `@import`s, CSS `url()` images/fonts and `<img>` sources (→ data URIs), while
  dead external `<script src>`s are dropped. Our own bundles ship one
  self-contained `_doc.css`; this generalizes that to **arbitrary third-party
  docsets** (Sphinx, etc.) whose pages pull many relative assets — required for
  real-docset breadth (ROADMAP P0; proven against the Django docs).
- A slim app-rendered header (docset · type · symbol + "open raw" ↗) sits above
  the frame; the frame renders the page body.
- **Theme bridge (postMessage):** the page applies its pre-paint theme from the
  `?theme=` query param (no flash); live toggles are sent host→frame as a
  `{source:'zeal',kind:'theme'}` message and applied without reloading. The host
  cannot touch `contentDocument` (opaque origin) — all interaction is messages,
  validated by `e.source === currentFrame.contentWindow`.
- **In-content navigation:** `a[data-path]` cross-links are intercepted **inside
  the frame** and forwarded host-ward as `{kind:'navigate',path}`; the host
  drives result selection + navigation. Our generated pages bake this bridge in
  (`make-bundles` BOOTSTRAP); **real docsets carry no bridge**, so the reader
  injects a generic one that also resolves plain relative `href`s (no `data-path`)
  to a Documents-relative path and scrolls to the symbol's fragment anchor.
- **Fragments:** `searchIndex.fragment` appends `#anchor`; exercised by the real
  bundles (e.g. Redis `EXPIRE#expire`) and by real docsets whose many-symbols-
  per-page layout relies on apple_ref anchors (`//apple_ref/...`), which the
  injected bridge scrolls to on load.

> **Why `srcdoc`, not a same-origin SW URL:** a Service Worker is disabled inside
> a sandboxed iframe that lacks `allow-same-origin` (whatwg/html#10585), and a SW
> cannot serve a *different* origin anyway. So the **host** (which the SW does
> control) fetches the page from OPFS and hands the bytes to the isolated frame
> via `srcdoc`. Isolation is identical to a cross-origin frame; the bridge is the
> three message shapes above and is stable across the PWA and Electron shells.

### Docset bundles (real — M3)
`make-bundles.mjs` generates real `.docset` bundles under `web/docsets/`
(`<Name>.docset/Contents/{meta.json, Resources/{docSet.dsidx, Documents/}}`) plus
the `index.json` manifest: **Bash** and **Lua** (Dash schema) and **Redis**
(ZDash / Core Data schema — no `searchIndex` table; the registry creates the
compatibility view over the Core Data tables). Pages are themed HTML with the inline theme/nav
bootstrap, cross-links, and fragment anchors. This is the production layout —
filesystem import (§9) and Electron download (§10) write the **same** structure;
adding a docset is data, not a pipeline change. (The spike's `make-docs.mjs` /
`web/docs/` single-index corpus remains on disk but is no longer loaded.)

## 8. Offline shell (built — M4)

What turned "spike served by Python" into an installable, fully-offline PWA.

1. **OPFS storage** (`web/opfs.mjs`). Each docset's bundle (`Contents/Resources/
   Documents/` tree + `docSet.dsidx` bytes + `meta.json`) is persisted in the
   Origin Private File System, keyed by docset id, mirroring the bundle layout.
   On first run OPFS **seeds itself** from the bundles shipped at `web/docsets/`
   (fetch `index.json` + files → write to OPFS); later loads read OPFS only and
   need no network. Persistent storage is requested via
   `navigator.storage.persist()`. **Topology decision:** the registry reads each
   `.dsidx` *bytes* from OPFS and `sqlite3_deserialize`s them in memory, so the
   ZDash `CREATE VIEW` runs in-memory with **no OPFS write** and no writer Worker
   — simpler than the OPFS-VFS path the spec originally sketched, and sufficient
   because the index is read-mostly. `opfs.mjs` still exposes the single write
   primitive (`writeFile` / `importDocset`) used by FS-import (§9).
2. **Service Worker** (`web/sw.js`). Intercepts `/zeal-docset/<id>/...` and serves
   files from OPFS — the direct analogue of a local HTTP server (a
   prefix→path mount, content-provider fallback, case-insensitive resolution,
   per-extension `Content-Type`). `resolveUrl` (the registry seam) now returns
   these SW URLs. The reader is served by the **host fetching through the SW**,
   not the frame pointing at a SW URL — because a SW is disabled inside a
   sandboxed frame (see §7's `srcdoc` note).
3. **App-shell caching.** `sw.js` precaches the app (`index.html`, `app.js`,
   `registry.mjs`, `fuzzy.mjs`, `search.mjs`, `content.js`, `styles.css`,
   `vendor/sqlite3.*`, icons, manifest), cache-first, versioned with
   old-cache cleanup on `activate`. **No fonts are shipped** — the app uses the
   platform-native font stacks (`--font-sans`/`--font-mono` in `styles.css`),
   so there are zero `googleapis`/`gstatic`/web-font requests.
4. **Manifest + icons.** `web/manifest.webmanifest` (standalone, themed colors)
   + rasterized `192/512/maskable` icons under `web/vendor/icons/`. Installable.

Resolved along the way: OPFS eviction → `persist()` requested + reported; quota
UX surfaced in the load stat. Still open: behavior under hard storage pressure on
large real docsets (§14).

## 9. Docset acquisition — both paths built (FS-import M5, feed download M8)

A docset feed (XML/JSON) lists `.tgz` archives; the app downloads, extracts, and
installs one (the feed carries `feed_url` and a `tarix` partial-extract flag).
Both paths are now built, and both funnel into **one** install
pipeline (`import.mjs` `collectFromFiles` → `docpack` → OPFS → live registry), so
a downloaded docset and a folder-imported one are byte-identical on disk:

1. **FS-import — built** (`web/import.mjs`). **File System Access API**
   (`showDirectoryPicker`) with a `<input webkitdirectory>` fallback for
   Firefox/Safari. The user picks a `.docset` folder; we locate the bundle root
   (the dir containing `Contents/Resources/docSet.dsidx`, tolerant of nesting),
   read every file, derive metadata (existing `meta.json` → else parse
   `Info.plist` for `CFBundleName`/`CFBundleIdentifier` → else folder name; brand
   color from the bundle or a deterministic hash; icon if present), write into
   OPFS via `opfs.importDocset` + append to `index.json`, then **add it live**
   (`registry.addDocset` opens the new `.dsidx` and merges it) — the docset
   appears in the rail and search with **no reload**, and **persists** across
   reloads (served from OPFS via the SW, no SW change needed). Fully local, no
   server, no CORS. Verified incl. the `Info.plist` path and duplicate-id
   handling.
2. **Feed download — built** (`web/feeds.mjs`, M8). Runs the feed →
   `.tgz` → extract → install flow **in the browser**: parse a Dash XML or JSON
   feed, download the archive (streaming
   progress), **gunzip via the platform `DecompressionStream` + a ustar/GNU/pax
   `tar` parser**, and hand the extracted files to the same `collectFromFiles`
   pipeline FS-import uses. **CORS is the blocker** in the PWA and is handled by a
   user-configurable **proxy** (stored per-origin, edited in the catalog dialog;
   `applyProxy` rewrites feed + archive URLs through it). The **Electron shell**
   (§10, `electron/feeds.js`) does the same CORS-free with a node `tar`. An
   **in-app catalog** (`web/catalog.json` — a starter list of real Dash feeds)
   drives browse + one-click install, plus add-by-feed-URL. The `tarix`
   partial-extract optimisation is **now built** (`web/tarix.mjs`, an
   implementation of the tarix archive format): a `tarix`-flagged feed downloads the
   `.tgz` + its `<archive>.tarix` index, **verifies** the index against the archive
   and — if usable — stores ONLY the metadata (the `.dsidx` the registry searches)
   plus the retained compressed archive, then serves each document **on demand**
   straight from the archive (seek → raw-inflate one record → tar-entry), so a
   tarix docset costs ~its download size in OPFS instead of the exploded tree. An
   unusable/absent index falls back to a full extract (verify-or-full-extract).
   Verified: `web/feeds.test.mjs` (37 unit) +
   `web/tarix.test.mjs` (8 unit: real flush-point fixture, random-access round-trip,
   verify + tamper-fallback) + `web/tests/catalog.spec.mjs` (3 e2e) +
   `web/tests/tarix.spec.mjs` (2 e2e: install → search → read, with a storage proof
   that Documents are NOT extracted).

### 9.3 Docset lifecycle — update / remove (built, M8)
Install-only was a leak, not a lifecycle. **Remove** (`opfs.removeDocset` deletes
the id-keyed OPFS subtree + rewrites the manifest; `registry.removeDocset` drops
the live docset, purges its path keys, and closes the SQLite connection) and
**update** (re-download from the stored `feed_url` and re-import in place — same
id, so `importDocsetPacked` overwrites and `registry.addDocset` replaces) are both
live (no reload). The manage dialog surfaces both with a two-click-confirm Remove,
plus origin-wide storage usage (`navigator.storage.estimate`). The bundle layout
is shared with FS-import + Electron, so a docset installed by any path is managed
by all of them.

## 10. Shell: PWA now, Electron later

| Option | Chromium currency | RAM/startup | Hotkey/tray | Download CORS | Status |
|--------|------------------|-------------|-------------|---------------|--------|
| **Pure PWA** | always current | best (no bundled engine) | ✗ | needs proxy / FS import | **primary (M4)** |
| **Electron** | bundled, tracks stable | no win vs Qt | ✓ | none | **chosen wrapper (M7)** |
| **Tauri** (system webview) | OS webview (WebKitGTK on Linux) | best native | ✓ | none | alternative |

With the global hotkey de-prioritised, the **pure PWA is the primary target**
(M4) and the default way to run Zeal Web. An **Electron wrapper** follows (M7) to
recover feed download (no CORS), system tray, and optional hotkey for users who
want the desktop-native experience. Electron is chosen over Tauri for
rendering consistency (bundled Chromium behaves identically across platforms,
matching the PWA's test target) and ecosystem maturity, accepting that it gives
no RAM/startup win over Qt; **Tauri remains a lighter alternative** if those
costs dominate. The same web core runs in all three — the shell only adds
filesystem/download, tray, and hotkey.

**M7 scaffold (`electron/`, built).** A runnable Electron structure that loads
the existing `web/` app and adds what the PWA can't: CORS-free feed download +
`tar` extraction (`feeds.js`, parsing the Dash feed fields and handling the
archive strip/traversal), a system tray, and an *optional*
global hotkey (off by default, per the de-prioritisation). **Key decision:** the
renderer is served from a registered `app://zeal` **secure custom origin** (not
`file://`, which is not a secure context and would break OPFS + the Service
Worker) — the Electron analogue of the SW / Zeal's `HttpServer`. Both shells
share one docset-bundle layout, so a docset installed by either reads in the
other. Secure IPC defaults throughout (contextIsolation on, nodeIntegration off,
sender-origin checks). Deps are declared but not installed (no network here); the
JS passes `node --check`, full `npm start` needs `npm install` + a display.

## 11. Roadmap

Proven (spike):
- **M0 — Search core** ✅ fuzzy port + sqlite-wasm parity (bit-for-bit).
- **M1 — UI** ✅ three-pane, themed, keyboard-driven.
- **M2 — Real HTML rendering** ✅ framed HTTP load + theme bridge + cross-links.

Build (landed):
- **M3 — Real multi-docset registry** ✅ `registry.mjs` replaces the path-heuristic
  identity; 3 real `.docset` bundles incl. the **ZDash view path** (compat view over
  the Core Data tables); reader **sandboxed** (`allow-scripts`, opaque origin) with the
  `postMessage` theme + nav bridge (§7). The `resolveUrl` storage seam isolates
  the backend.
- **M4 — Offline shell (PWA)** ✅ OPFS persistence + self-seed, Service Worker
  serving docset files + app-shell precache, manifest + icons, platform-native
  fonts (no web fonts). Installable; verified offline (zero CDN requests). *Primary ship.*
- **M5 — Acquisition (FS-import)** ✅ `import.mjs` — File System Access (+ webkit
  fallback) + zip → OPFS, plist/meta derivation, live add + persistence.
- **M6 — Perf hardening** ✅ result-preserving LIKE-subsequence pre-filter
  (`search.mjs`), wired into the registry query; **5–7× on typical queries**,
  byte-identical (`bench.mjs`). Native-`zealScore` custom build documented
  (`web/PERF.md`) as the deferred option for the short-query worst case.
- **M7 — Electron wrapper** ✅ scaffold (`electron/`) — `app://` secure-origin
  renderer, CORS-free feed download + extract, tray, optional hotkey. Now run
  end-to-end (headless via `xvfb` + Playwright `_electron`): boots the web core
  under `app://` with the SW + OPFS backend live. First run fixed two scaffold
  bugs — the `app://` scheme lacked `allowServiceWorkers` (SW silently failed →
  dev-server fallback), and the `/docsets/` mount shadowed the bundled seed (moved
  native downloads to `/zeal-download/`). The native CORS-free download is wired
  into the renderer: `window.zealNative.fetchUrl` (preload → main `net.fetch`) is
  passed as the `feeds.mjs` `fetchImpl`, so the in-app catalog installs feeds with
  no proxy through the SAME OPFS pipeline as the PWA. Tested: opt-in
  `tests/electron-smoke.spec.mjs` (2 e2e: boot + native feed install via loopback).
- **M8 — Acquisition complete + lifecycle** ✅ feed download in the browser
  (`feeds.mjs`: feed parse + `.tgz` extract), the in-app catalog + add-by-URL +
  CORS-proxy setting (`app.js`, `catalog.json`), and docset update / remove
  (`opfs.removeDocset` + `registry.removeDocset`). The §9.2 gap the spike left
  open is closed; both acquisition paths share one install pipeline. Tested:
  `feeds.test.mjs` (28 unit) + `tests/catalog.spec.mjs` (3 e2e).
- **M9 — Real-docset breadth (first cut)** 🟡 proven against a real third-party
  docset (the **Django** docs: 5,621 symbols, WAL-mode `.dsidx`, a pre-existing
  ZDash `searchIndex` view). Fixed the gaps our self-contained generated bundles
  hid: read-time inlining of all relative assets (`assembleDoc`), neutralized
  external scripts, and an injected nav bridge for pages lacking ours (relative
  cross-links + apple_ref fragment scroll). Tested: `tests/real-docset.spec.mjs`
  (3 e2e). Remaining: the multi-docset breadth sweep (network-blocked here).
- **M10 — Failure UX, first cut** 🟡 a single pure classifier (`web/failures.mjs`,
  unit-tested by `failures.test.mjs` — 36 assertions) turns raw errors / capability
  probes into first-class UI: a fatal "unsupported browser" screen when there's no
  WebAssembly; a persistent, dismissible **Limited-mode banner** when the
  offline/storage backend is unavailable (insecure context / private storage / no
  SW / SW failed to start) while the app runs read-only via the dev-server
  fallback; an "out of storage" toast on a quota error; and a surfaced banner when
  a docset is skipped at boot (corrupt `.dsidx` / not-a-docset) instead of a silent
  `console.error`. Tested: `tests/failure-ux.spec.mjs` (3 e2e). Remaining:
  mid-session quota/SW-update recovery prompts.
- **M11 — Accessibility, first cut** 🟡 the search field is now an ARIA combobox
  owning the result `listbox`, with the active option tracked via
  `aria-activedescendant` (focus stays in the input; ↑/↓ move the descendant).
  Rail facets became real `<button aria-pressed>` toggles (keyboard-operable);
  landmarks (`nav`/results/reader) are labelled and decorative glyphs
  `aria-hidden`. The catalog dialog gained a focus trap + return-focus (collapsed
  `<details>` content excluded from the cycle) and `aria-haspopup`/`-expanded` on
  the add-menu trigger. A pure contrast audit (`web/a11y-contrast.test.mjs`, 52
  checks) parses the `styles.css` tokens and asserts WCAG AA on every surface;
  `--ink-3` was retuned to clear 4.5:1 in both themes. Tested: `tests/a11y.spec.mjs`
  (5 e2e) + the contrast unit. Remaining: real-screen-reader (AT) verification.
- **M12 — Tarix partial-extract** ✅ the tarix optimisation (§9.2, an
  implementation of the tarix archive format) built in the web core
  (`web/tarix.mjs`): a `tarix`-flagged feed downloads the `.tgz` + `<archive>.tarix`
  index, verifies the index against the archive, stores ONLY the metadata + the
  retained compressed archive, and serves each document on demand (seek →
  `deflate-raw` one record → tar-entry) — a tarix docset costs ~its download size in
  OPFS, not the exploded tree. Unusable/absent index → full-extract fallback
  (verify-or-full-extract). Same path applies in Electron (it runs the web core).
  Tested: `tarix.test.mjs` (8 unit, real flush-point fixture + tamper-fallback),
  `feeds.test.mjs` (+ index helpers), `tests/tarix.spec.mjs` (2 e2e: install →
  search → read with a not-extracted storage proof).

Next — **product, not architecture** (full plan in [ROADMAP.md](./ROADMAP.md)):
- **Real-docset breadth — finish the sweep** — the machinery is built and proven
  (M9); run the rest of the top docsets through and fix the long tail (50k+
  symbols → revisit perf + OPFS quota); pick the theme-bridge policy for arbitrary
  docset CSS (§14).
- **CI** — run `test:unit` + `test:e2e` on every push; harden the one flaky e2e.
- **Accessibility — verify with real AT** — the ARIA wiring + AA contrast landed
  (M11); what remains is confirming the lived screen-reader experience (NVDA/
  VoiceOver) and the mid-session recovery prompts shared with the failure-UX work.
- **License & branding** — add a top-level `LICENSE`; settle the upstream-Zeal
  relationship and product name.
- Decide whether to ship the native `zealScore` build (§5 / `web/PERF.md`).

## 12. File inventory

| File | Role |
|------|------|
| **Search core (M0)** | |
| `fuzzy.mjs` · `web/fuzzy.mjs` | `zealScore` — JS implementation of the fzy matcher (MIT). node + browser. |
| `fuzzy.test.mjs` | 72-assertion oracle vs fzy's documented properties. |
| `search-node.mjs` · `validate-wasm.mjs` | Native + sqlite-wasm parity harnesses. |
| **Docsets (M3)** | |
| `make-bundles.mjs` | Builds the real `.docset` bundles + `index.json` (Dash + ZDash). |
| `web/docsets/**` | The 3 generated bundles (Bash, Lua, Redis) + manifest. |
| `web/registry.mjs` | Multi-docset registry, ZDash view, fuzzy query, `resolveUrl` seam. |
| **App / UI (M1–M2)** | |
| `web/index.html` | App shell (local fonts, manifest, SW registration). |
| `web/app.js` | Search wiring, UI, facets, sandboxed reader, theme bridge. |
| `web/content.js` | Empty-state renderer. |
| `web/failures.mjs` | Failure UX (M10): pure classifier — fatal screens, degraded-mode banner, quota/corrupt-index wording. |
| `web/failures.test.mjs` | 36 unit assertions pinning the failure-state branches + wording. |
| `web/a11y-contrast.test.mjs` | Contrast audit (M11): parses `styles.css` tokens, asserts WCAG AA (52 checks, both themes). |
| `web/styles.css` | Design system + tokens; platform-native font stacks (no web fonts). |
| **Offline shell (M4)** | |
| `web/sw.js` | Service Worker: app-shell precache + serve docsets from OPFS. |
| `web/opfs.mjs` | OPFS storage: seed, read, the `writeFile`/`importDocset` primitive. |
| `web/manifest.webmanifest` · `web/vendor/icons/**` | PWA manifest + icons. |
| `web/vendor/sqlite3.*` | Vendored sqlite-wasm. |
| **Acquisition (M5/M8)** | |
| `web/import.mjs` | FS-import: picker + traversal + plist parse + zip → OPFS; the shared install pipeline (`collectFromFiles`). |
| `web/feeds.mjs` | Feed download: Dash XML/JSON parse, archive download, `.tgz` extract (gunzip + tar), CORS proxy, tarix index download/extract. |
| `web/tarix.mjs` | Tarix partial-extract reader (implements the tarix archive format): seek → raw-inflate one record → tar-entry; sqlite-wasm index + OPFS random-access glue. |
| `web/catalog.json` | Starter docset catalog (real Dash feeds) for the in-app browse/install UI. |
| `web/feeds.test.mjs` | 37 unit tests: feed parse + tar.gz round-trip + tarix index helpers. |
| `web/tarix.test.mjs` | 8 unit tests: real flush-point fixture, random-access round-trip, verify + tamper-fallback. |
| `web/tests/fixtures/make-tarix-fixture.mjs` | Builds a real tarix `.tgz` (stored-block restart points) + SQLite `tarindex`. |
| `web/tests/catalog.spec.mjs` | E2e: open catalog, install-from-feed (stubbed), remove. |
| `web/tests/tarix.spec.mjs` | E2e: install a `tarix` feed → search → read a page served from the archive; proves Documents are not extracted. |
| `web/tests/real-docset.spec.mjs` | E2e (M9): a real Django docset — import, search, asset inlining, injected bridge, cross-link nav. Skips if the fixture is absent. |
| `web/tests/failure-ux.spec.mjs` | E2e (M10): degraded mode (SW removed) — limited-mode banner, read-only search, refused import, dismiss. |
| `web/tests/a11y.spec.mjs` | E2e (M11): combobox/listbox search, toggle-button facets, labelled landmarks, catalog focus trap + return-focus. |
| **Perf (M6)** | |
| `web/search.mjs` | LIKE-subsequence pre-filter (wired into `registry.mjs`). |
| `bench.mjs` · `web/PERF.md` | 50k benchmark; native-build notes. |
| **Electron (M7)** | |
| `electron/**` | `main.js` (`app://`, tray, hotkey, `zeal:fetch-url` CORS-free bridge), `preload.js` (`window.zealNative`), `feeds.js`, `package.json`. |
| `web/tests/electron-smoke.spec.mjs` | E2e (M7, **opt-in**): launches the real shell (`_electron`), asserts `app://` boot (SW + OPFS) and native feed install with no proxy via loopback. Skips unless `ELECTRON_SMOKE=1` + binary present. |
| **Spike leftovers (unused)** | |
| `make-docset.mjs` · `make-docs.mjs` · `web/docs/**` · `web/docset.dsidx` | Old single-index corpus; superseded by `web/docsets/**`. |

## 13. How to run

```sh
# Verify the core
node fuzzy.test.mjs        # 72/72 fuzzy port correctness
node bench.mjs             # prefilter vs naive: identical results, 5–7× faster

# Build docsets + run the app (PWA)
node make-bundles.mjs      # generate the 3 real .docset bundles + index.json
cd web && python3 -m http.server 8080
# open http://localhost:8080  (localhost is a secure context → SW + OPFS work)
# first load seeds OPFS from the bundles; reloads run fully offline.
# add a docset: rail "+" → pick a .docset folder (or unpacked dir).

# Electron shell (needs install + a display)
cd electron && npm install && npm start
```

## 14. Open questions

- **Perf at real scale** — the LIKE pre-filter (M6) handles typical queries; the
  ≤2-char worst case and 50k+-symbol real docsets still need measuring before
  deciding on the native-`zealScore` build (`web/PERF.md`).
- **OPFS under hard storage pressure** — `persist()` is requested, but eviction
  behavior on large real docset libraries is untested.
- **Theme bridge across arbitrary real docset CSS** — generated bundles cooperate
  with the `[data-theme]` switch; real third-party CSS does not. As of M9 real
  docsets render in their **own (light) styling** while the chrome themes — the
  injected bridge sets `data-theme` best-effort but the docset's own CSS ignores
  it. Still open: theme only the chrome (current behavior) vs. per-docset light/
  dark handling.
- **Feed download at scale (§9.2)** — the path is built; what's open is operating
  it: a default/hosted CORS proxy for the PWA (vs. asking users to supply one) and
  pulling the full Dash feed index instead of the hand-curated `catalog.json`.
  (`tarix` partial extract — formerly listed here — is now built; see §9.2.)
