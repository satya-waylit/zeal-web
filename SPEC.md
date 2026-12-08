<!-- Copyright (c) 2026 Waylit -->
<!-- SPDX-License-Identifier: MIT -->

# Zeal Web — Specification

Status: **build — M0–M13 landed** · the full local-first app is built and verified:
search core + UI (M0–M2), real multi-docset registry (M3), installable offline PWA with
OPFS + Service Worker (M4), the result-preserving search pre-filter (M6), failure UX and
a first accessibility pass (M10–M11). As of **M13** docs are **one SQLite file per doc
version** (docdb), acquired two ways: a **versioned catalog** built by a CI pipeline from
DevDocs scrapers and published to R2, and **local `.docset`/`.zip` import** converted to
docdb (§9). The earlier Kapeli-feed download, tarix reader, CORS-proxy setting,
first-run seeding and Electron shell were removed in M13; their milestones below are
kept as history. Remaining work is **product** — see [ROADMAP.md](./ROADMAP.md). See
the roadmap below (§11) for per-milestone status.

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
- **Shell:** **PWA only.** (An Electron wrapper was built in M7 and removed in M13;
  the tray and global hotkey went with it. See §10.)
- **Acquisition:** **a versioned catalog plus local import.** Docs we build in CI
  are published to R2 and installed from an in-app catalog; any Dash/ZDash
  `.docset` can still be imported from disk (§9).
- **UI:** three-pane, Dash-style. The user prefers Dash over devdocs.io.
- **Theme:** light + dark with a toggle (respects OS).

## 2. Goals / non-goals

**Goals**
- Run Zeal's existing docset format (`.dsidx` + HTML `Documents/`) unmodified.
- Preserve fuzzy search ranking behaviour bit-for-bit (the `zealScore` function).
- A fast, keyboard-driven, good-looking three-pane UI that beats the current one.
- Offline-first: no network needed to search or read installed docsets.
- Installable as a PWA.

**Non-goals (for now)**
- Global hotkey, system tray, OS-level integration, a desktop shell.
- Zeal/Dash compatibility of the *installed* format (import of `.docset` is kept).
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
│ Storage / serving                    [BUILT — M4/M13, §8]     │
│  ├─ OPFS: one docdb file per doc version, persisted           │
│  └─ Service Worker: serves doc files from OPFS (host fetch)   │
├──────────────────────────────────────────────────────────────┤
│ Acquisition                          [BUILT — M5/M13, §9]     │
│  ├─ catalog: versioned catalog.json on R2 → download docdb    │
│  ├─ local import: .docset folder / .zip → convert → docdb     │
│  └─ lifecycle: enable · update (opt-in) · remove        §9.3  │
├──────────────────────────────────────────────────────────────┤
│ Pipeline (CI, outside the app)                   [M13, §9.4]  │
│  └─ DevDocs scrapers + overlay → docdb files → R2             │
└──────────────────────────────────────────────────────────────┘
```

The seam that makes this work: Zeal already serves docset pages over a **local
HTTP server** (`cpp-httplib`) because Chromium refuses `file://` for some
content. That server maps 1:1 onto a **Service Worker** serving from OPFS in the
PWA, reached through the registry's single `resolveUrl` indirection, so the
renderer is swappable behind that one seam.

## 4. Data model

Installed docs are **docdb** files (§8): one SQLite database per doc version with
`meta(key,value)`, a Dash-shaped `searchIndex(id,name,type,path,fragment)` and
`files(path,body)` holding every page gzipped. The fuzzy query runs over it
unchanged. The two shapes below are what **local import** accepts and converts.

A Dash docset is a bundle:

```
Name.docset/Contents/Resources/
  docSet.dsidx      # SQLite index
  Documents/        # the actual HTML/CSS/JS, referenced by searchIndex.path
```

Two index schemas, both handled (at import time, by `web/docset-convert.mjs`):
- **Dash:** a `searchIndex(id, name, type, path[, fragment])` table directly.
- **ZDash** (Apple Core Data): normalized `ztoken` / `ztokenmetainformation` /
  `zfilepath` / `ztokentype` tables. Import flattens them into a plain Dash-style
  `searchIndex` (a join along the Core Data foreign keys), so docdb has one shape.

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
  (`make-bundles` BOOTSTRAP); **DevDocs pages and real docsets carry no bridge**, so the reader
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
> three message shapes above and is stable.

### Test fixtures (`make-bundles.mjs`)
`make-bundles.mjs` builds **test fixtures only**: Bash and Lua (Dash schema) and
Redis (ZDash / Core Data schema) as docdb files, via the same converter local import
uses, so both input schemas stay exercised. The app ships and seeds no docs. (The
spike's `make-docs.mjs` / `web/docs/` corpus remains on disk but is not loaded.)

## 8. Offline shell (built — M4)

What turned "spike served by Python" into an installable, fully-offline PWA.

1. **OPFS storage** (`web/opfs.mjs`, `web/docdb.mjs`). Each installed doc version is
   one file, `docsets/<id>/doc.docdb`, plus an entry in `docsets/index.json`
   (`opfs.installDocDb`; the manifest is written last, so a crash never lists a
   missing file, and replacing keeps the old file until the new one is swapped in).
   **docdb** is one SQLite database: `meta` (incl. `format`), `searchIndex`, and
   `files(path, body)` with each page **gzipped** (decompressed on read). The app
   starts empty; nothing is seeded. Installs from an older build (manifest entries
   without `docdb`) are removed once at boot by `opfs.clearLegacy`, with a one-time
   notice asking the user to re-add them from the catalog. Persistent storage is
   requested via `navigator.storage.persist()`. The registry reads each docdb's
   bytes from OPFS and `sqlite3_deserialize`s them in memory, so there is no OPFS
   write path at query time and no writer Worker.
2. **Service Worker** (`web/sw.js`). Intercepts `/zeal-docset/<id>/...` and serves
   files out of the docdb in OPFS — the direct analogue of a local HTTP server (a
   prefix→path mount, content-provider fallback, case-insensitive resolution,
   per-extension `Content-Type`). `resolveUrl` (the registry seam) now returns
   these SW URLs. The reader is served by the **host fetching through the SW**,
   not the frame pointing at a SW URL — because a SW is disabled inside a
   sandboxed frame (see §7's `srcdoc` note).
3. **App-shell caching.** `sw.js` precaches the app (`index.html`, `app.js`,
   `registry.mjs`, `fuzzy.mjs`, `search.mjs`, `docdb.mjs`, `catalog.mjs`, `config.mjs`, `content.js`, `styles.css`,
   `vendor/sqlite3.*`, icons, manifest), cache-first, versioned with
   old-cache cleanup on `activate`. **No fonts are shipped** — the app uses the
   platform-native font stacks (`--font-sans`/`--font-mono` in `styles.css`),
   so there are zero `googleapis`/`gstatic`/web-font requests.
4. **Manifest + icons.** `web/manifest.webmanifest` (standalone, themed colors)
   + rasterized `192/512/maskable` icons under `web/vendor/icons/`. Installable.

Resolved along the way: OPFS eviction → `persist()` requested + reported; quota
UX surfaced in the load stat. Still open: behavior under hard storage pressure on
large real docsets (§14).

## 9. Docset acquisition — catalog + local import (M13)

Two paths, **one install** (`opfs.installDocDb` → live `registry.addDocset`), so a doc
installed either way is the same single file on disk.

### 9.1 Versioned catalog
`web/catalog.mjs` fetches `catalog.json` from `catalogUrl()` (`web/config.mjs`:
`DEFAULT_CATALOG_URL`, which is `''` in the source and filled in at deploy from the
`release` environment's `CATALOG_URL` variable, overridden
by `localStorage['zeal-catalog-url']`). The catalog dialog (the existing 560px dialog)
shows **one row per doc with one chip per version**. A chip enables a version
(downloads one `.docdb`, verified against the catalog), disables it, or shows
"update available" when a republished build exists. Updates are never automatic and
the installed copy keeps working until the user updates. Each chip shows its download
size, and the app checks `navigator.storage.estimate()` before downloading and warns
when storage is too low. An "Installed" section lists everything on the device,
including locally imported docs. A failed download leaves the version disabled with a
retry. With no catalog URL configured the dialog says no catalog is set up yet (no
Retry); when the catalog can't load (or offline) it says it can't reach the catalog,
with Retry. Either way installed docs and local import still work.

Search covers **every enabled version**. Each version is its own rail entry labelled
"<name> <version>", and results show a `.ver` badge when a doc has several installed.

### 9.2 Local import
`web/import.mjs` — File System Access API (`showDirectoryPicker`) with an
`<input webkitdirectory>` fallback, plus a dropped or picked `.zip`. It locates the
bundle root (the dir containing `Contents/Resources/docSet.dsidx`), derives metadata
(`meta.json` → `Info.plist` → folder name), and `web/docset-convert.mjs` converts it
(**Dash or ZDash**; ZDash is flattened to a Dash-style index) into a docdb, which is
installed and added live with no reload. Fully local, no network, no CORS.

### 9.3 Lifecycle — enable / update / remove
**Remove** (`opfs.removeDocset` + `registry.removeDocset`: deletes the OPFS subtree,
rewrites the manifest, closes the SQLite connection) and **update** (re-download the
catalog's current build and `installDocDb` over it) are both live. Storage usage is
shown in the dialog.

### 9.4 The build pipeline (`pipeline/`)
All scraping and conversion happens in CI, never in the browser.
`.github/workflows/docsets.yml` runs weekly and on manual dispatch: it checks out
`freeCodeCamp/devdocs`, runs its scrapers (plus our **overlay** scrapers in
`pipeline/overlay/` for docs DevDocs lacks, e.g. `crispy_forms`) per the recipes in
`pipeline/docs.json`, repacks each doc version into a docdb (`devdocs-to-docdb.mjs`,
reusing `web/docdb.mjs`), builds `catalog.json`, and uploads to Cloudflare R2
(`r2.mjs`): a private bucket with `catalog.json` and `docs/`, which the app's Worker
(`worker/index.mjs`) serves read-only on the app's own origin, and an optional private
bucket for raw archives. **Version rules** (`versions.mjs`): a version is the
project's own `major` or `minor` series (or `none` for a single rolling doc); bug-fix
releases fold in and republish in place; the catalog keeps the newest 3 plus any
version still supported per endoflife.date. A scraper that fails is skipped and
reported; it never fails the whole run. `catalog.json` is re-uploaded after each doc
that changes it, right after that doc's file, so a timed-out run keeps the docs it
already built. A recipe may set a `prepare` command, run in the DevDocs checkout
before generating, for scrapers that read local sources. Each page keeps DevDocs' own attribution
block, so upstream credit and license travel inside each file. See
[`pipeline/README.md`](./pipeline/README.md).

## 10. Shell: PWA only

The app is a pure installable PWA. An Electron wrapper (M7) was built to recover
CORS-free feed download, a tray and an optional hotkey; with the feed path gone
(§9) it no longer earned its keep and was removed in M13. Users who relied on the tray
or global hotkey lose them; the installed PWA replaces the desktop app. Tauri (system
webview) remains an option if a native shell is ever wanted again.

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
- **M7 — Electron wrapper** ✅ *(historical; removed in M13)* scaffold (`electron/`) — `app://` secure-origin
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
- **M8 — Acquisition complete + lifecycle** ✅ *(historical; feed path removed in M13)* feed download in the browser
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
- **M12 — Tarix partial-extract** ✅ *(historical; removed in M13)* the tarix optimisation (§9.2, an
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

- **M13 — Self-built docs: DevDocs pipeline, docdb, versioned catalog** ✅ replaced
  the Kapeli-feed path. (Numbered M13 because M12 above is the tarix work this
  supersedes.) **Removed:** feed parsing and the in-browser `.tgz` extract, the tarix
  reader, the CORS-proxy setting and add-by-URL, first-run seeding of
  Bash/Lua/Redis, the docpack store, and the Electron shell with its smoke test.
  **Added:** the docdb single-file format (`web/docdb.mjs`); `opfs.installDocDb` and a
  one-time legacy-clear notice; local import converted to docdb for Dash and ZDash
  (`web/docset-convert.mjs`); the versioned catalog (`web/catalog.mjs`,
  `web/config.mjs`) with a one-row-per-doc dialog, version chips, update state, sizes
  and a storage check; multi-version search with `<name> <version>` labels and a
  `.ver` badge; and the `pipeline/` build (recipes, version rules, catalog model,
  DevDocs→docdb, R2 upload, `build.mjs`) with two workflows, `test.yml` (unit + e2e on
  PRs and main; now `ci.yml`, run on main by `deploy.yml`) and `docsets.yml` (weekly scrape + upload). The catalog fixtures are
  generated at pretest; the package manager is pnpm. **Risks carried:** DevDocs scrapers
  read live sites, so a redesign or outage breaks that doc until fixed; DevDocs is a
  moving upstream (pinning trades scraper fixes for stability); docdb files are larger
  than `.tgz` (per-page gzip keeps downloads reasonable); users with older installs lost
  them at the update; the tray and global hotkey are gone. Tested:
  `docdb.test.mjs`, `catalog.test.mjs`, `docset-convert.test.mjs`, the `pipeline/test/`
  suites, `tests/catalog.spec.mjs`, `tests/legacy.spec.mjs`.

Next — **product, not architecture** (full plan in [ROADMAP.md](./ROADMAP.md)):
- **Real-docset breadth — finish the sweep** — the machinery is built and proven
  (M9); run the rest of the top docsets through and fix the long tail (50k+
  symbols → revisit perf + OPFS quota); pick the theme-bridge policy for arbitrary
  docset CSS (§14).
- **Point the app at the real catalog** — create the R2 bucket, set the `release`
  environment's secrets and `CATALOG_URL`, and verify the first CI scrape (see ROADMAP).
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
| **Docs & fixtures** | |
| `make-bundles.mjs` | Builds the Bash/Lua (Dash) + Redis (ZDash) docdb **test fixtures**. |
| `web/registry.mjs` | Multi-version registry, fuzzy query, `resolveUrl` seam. |
| **App / UI (M1–M2)** | |
| `web/index.html` | App shell (local fonts, manifest, SW registration). |
| `web/app.js` | Search wiring, UI, facets, sandboxed reader, theme bridge. |
| `web/content.js` | Empty-state renderer. |
| `web/failures.mjs` | Failure UX (M10): pure classifier — fatal screens, degraded-mode banner, quota/corrupt-index wording. |
| `web/failures.test.mjs` | 36 unit assertions pinning the failure-state branches + wording. |
| `web/a11y-contrast.test.mjs` | Contrast audit (M11): parses `styles.css` tokens, asserts WCAG AA (52 checks, both themes). |
| `web/styles.css` | Design system + tokens; platform-native font stacks (no web fonts). |
| **Offline shell (M4)** | |
| `web/sw.js` | Service Worker: app-shell precache + serve docs from OPFS. |
| `web/docdb.mjs` · `web/docdb.test.mjs` | The single-file docdb format and its tests. |
| `web/opfs.mjs` | OPFS storage: `installDocDb`, `clearLegacy`, remove, estimate. |
| `web/manifest.webmanifest` · `web/vendor/icons/**` | PWA manifest + icons. |
| `web/vendor/sqlite3.*` | Vendored sqlite-wasm. |
| **Acquisition (M5/M13)** | |
| `web/import.mjs` | Local import: picker + traversal + plist parse + zip → install pipeline. |
| `web/docset-convert.mjs` · `.test.mjs` | `.docset` (Dash/ZDash) → docdb conversion. |
| `web/catalog.mjs` · `web/config.mjs` · `web/catalog.test.mjs` | Versioned catalog: load, rows, chip states, download + verify; catalog URL config. |
| `web/tests/catalog.spec.mjs` · `legacy.spec.mjs` | E2e: catalog install/update/remove; legacy-clear notice. |
| `web/tests/fixtures/make-catalog-fixtures.mjs` | Generates the catalog fixtures at pretest. |
| `web/tests/real-docset.spec.mjs` | E2e (M9): a real Django docset via local import. Skips if the fixture is absent. |
| `web/tests/failure-ux.spec.mjs` | E2e (M10): degraded mode (SW removed) — limited-mode banner, read-only search, refused import, dismiss. |
| `web/tests/a11y.spec.mjs` | E2e (M11): combobox/listbox search, toggle-button facets, labelled landmarks, catalog focus trap + return-focus. |
| **Pipeline (M13)** | |
| `pipeline/docs.json` · `versions.mjs` · `catalog.mjs` | Recipes; series/keep rules; catalog model. |
| `pipeline/devdocs-to-docdb.mjs` · `build.mjs` · `r2.mjs` | DevDocs output → docdb; the CLI; R2 upload. |
| `pipeline/overlay/**` · `pipeline/test/**` | Our overlay scrapers (new files, not DevDocs code); pipeline unit tests. |
| `.github/workflows/ci.yml` · `deploy.yml` · `docsets.yml` | CI: unit + e2e; deploy to Workers on main; weekly scrape + upload. |
| `deploy/build-site.mjs` · `wrangler.jsonc` | The deployable site (`dist/site`) and its Workers static-assets config. |
| **Perf (M6)** | |
| `web/search.mjs` | LIKE-subsequence pre-filter (wired into `registry.mjs`). |
| `bench.mjs` · `web/PERF.md` | 50k benchmark; native-build notes. |
| **Spike leftovers (unused)** | |
| `make-docset.mjs` · `make-docs.mjs` · `web/docs/**` · `web/docset.dsidx` | Old single-index corpus; superseded by `web/docsets/**`. |

## 13. How to run

```sh
pnpm install
pnpm run test:unit         # fuzzy parity, docdb, catalog, converter, pipeline, ...
pnpm run test:fixtures     # Bash/Lua/Redis docdb + import + catalog fixtures (tests only)
cd web && python3 -m http.server 8080
# open http://localhost:8080  (localhost is a secure context → SW + OPFS work)
# the app starts empty: "Get & manage" → the catalog (needs a catalog URL; set
# localStorage['zeal-catalog-url'] or DEFAULT_CATALOG_URL) or a local .docset/.zip.
pnpm run test:e2e
pnpm run pipeline:build -- --devdocs <checkout> --dry-run --only click   # see pipeline/README.md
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
- **Pipeline operations (§9.4)** — the first live CI scrape is unverified: the
  `crispy_forms` overlay has not run against the live site, and whether DevDocs ships
  a `celery` scraper is unconfirmed. Whether to pin the DevDocs checkout (stability) or
  track `main` (scraper fixes) is open, as is when to backfill older supported versions.
