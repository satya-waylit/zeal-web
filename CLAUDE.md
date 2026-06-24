# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local-first, installable **web app** (PWA) for browsing Dash/Zeal docsets, plus an **Electron** wrapper
around the same core. It loads **unmodified Dash `.dsidx` SQLite indexes**, runs Zeal's **exact** fuzzy search
query, and ranks with **`zealScore`** — the one custom SQLite UDF Zeal relies on — entirely in JS + WASM, no
native code. Docsets persist offline in OPFS and are served by a Service Worker, so search and reading need no
network.

The shipping app lives in **`web/`**. The repo began as a spike proving Zeal's search core can run as a pure
web app; that's done, and it is now a built-out app. Read these in order of authority before non-trivial work:

- **`SPEC.md`** — plan of record: architecture, data model, design system, offline shell, build log (M0–M11),
  open risks. The source comments cross-reference its sections (e.g. "SPEC §5").
- **`ROADMAP.md`** — remaining path to a finished product.
- **`README.md`** — quick tour and run instructions.
- **`web/PERF.md`** — the search performance caveat and the planned custom-WASM fix.

> **`zeal/`** is the **vendored upstream Zeal C++/Qt application** (GPL-3.0), kept locally as a behavioural
> reference only — it is *not* part of this app's build, and **none of its code is copied or ported into the
> app** (the app is MIT; see Conventions). Its own `zeal/CLAUDE.md` documents it. When you need to match a
> behaviour, describe the **format/spec** it implements (Dash `.docset`, the feed format, tarix), not a
> `zeal/*.cpp` line.

## Commands

```sh
# Unit tests (no browser) — run these first; fast.
npm run test:unit
#   individually:
node fuzzy.test.mjs            # 72/72 zealScore parity vs the fzy reference
node web/docpack.test.mjs      # per-docset SQLite blob store
node web/feeds.test.mjs        # feed parse + .tgz extract + tarix → install pipeline
node --test web/tarix.test.mjs # tarix partial-extract engine (node:test runner)
node web/failures.test.mjs     # failure-state classification
node web/a11y-contrast.test.mjs # WCAG AA contrast of design tokens (both themes)

# Build the shipped docset bundles + web/docsets/index.json manifest.
node make-bundles.mjs          # Bash, Lua (Dash schema) + Redis (ZDash schema)

# Serve and open the app (localhost is a secure context → SW + OPFS work).
cd web && python3 -m http.server 8080   # or `caddy run` (Caddyfile, faster)
# open http://localhost:8080

# End-to-end tests (Playwright, Chromium). pretest:e2e builds fixtures automatically.
npm run test:e2e                       # all specs under web/tests/
npm run test:e2e -- search.spec.mjs    # a single spec file
npm run test:e2e -- -g "ranked results" # a single test by title
npm run test:fixtures                  # rebuild fixtures only

# Electron shell (needs `npm install` + a display).
cd electron && npm install && npm start
#   headless: xvfb-run -a npm start
ELECTRON_SMOKE=1 xvfb-run -a ./node_modules/.bin/playwright test electron-smoke  # opt-in
```

### Environment quirks (this machine)

- **Playwright browsers aren't published here.** `playwright.config.mjs` auto-discovers a full Chromium in
  `~/.cache/ms-playwright` and points `executablePath` at it (override via `PW_CHROMIUM_PATH` or
  `PLAYWRIGHT_BROWSERS_PATH`). Don't run `playwright install`.
- **`grep` alias is broken** — bare `grep` returns nothing; use `command grep`.
- **Real-docset network is blocked** (kapeli egress). `real-docset.spec.mjs` skips unless a real
  `Django.docset.zip` is present at the repo root or `web/tests/fixtures/`; one is already at the root.
- E2E specs that import/install a docset share OPFS state and **must not run in parallel** (configured).

## Architecture

The whole design rests on one seam: **Zeal serves docset pages over a local HTTP server; that maps 1:1 onto a
Service Worker serving from OPFS (PWA) or an `app://` origin (Electron).** Both are reached through the
registry's single `resolveUrl(docsetId, relPath)`. Keep all docset path→URL construction inside that function;
nothing in `registry.mjs` or `app.js` should build a docset file URL directly.

Layers (all in `web/`):

- **Search core** — `fuzzy.mjs` (`zealScore`, a JS implementation of the **fzy** algorithm, MIT; registered
  as a SQL UDF) + `@sqlite.org/sqlite-wasm`. `search.mjs` adds a result-preserving `LIKE`-subsequence
  pre-filter that shrinks the row set before the per-row UDF runs (cuts JS↔WASM boundary cost ~5–7×; see
  PERF.md). The fuzzy query (`FUZZY_SQL`) lives in `registry.mjs`, built over the `searchIndex` schema.
- **Registry** — `registry.mjs`: discovers docsets from a manifest (`index.json`, never a browser FS scan),
  opens each `docSet.dsidx` in sqlite-wasm, registers the UDF per connection, **detects schema** (presence of
  a `searchIndex` table ⇒ Dash, else ZDash), and for **ZDash** creates a compatibility `searchIndex` VIEW
  over the Apple Core Data tables so the identical query runs over either schema. Runs the query per docset and
  **merges** results re-sorted by score. Identity (name, color, icon, schema) comes from each bundle's
  `meta.json` — never inferred from a symbol's path.
- **Storage / serving** — `opfs.mjs` (persist bundles in OPFS), `docpack.mjs` (per-docset SQLite blob store),
  `sw.js` (the Service Worker: precaches the app shell, serves docset files from OPFS).
- **Acquisition** — two paths into **one install pipeline**: `feeds.mjs` (feed → `.tgz` → extract; feeds that
  ship a **tarix** index stay compressed and are read on demand via `tarix.mjs`) and `import.mjs` (pick a
  `.docset` folder or drop a zipped one via the File System API). Both produce a docpack written to OPFS.
- **UI** — `index.html` + `app.js` (the bulk of the app) + `content.js` + `styles.css`. Three-pane,
  keyboard-driven: rail (docsets + type facets), results (fuzzy-highlighted, Dash type sigils), reader (the
  docset's **real HTML** in a sandboxed iframe, with a theme/nav bridge). Platform-native font stacks (no
  web fonts), light/dark following the OS — sqlite-wasm is **vendored** under `web/vendor/`, no CDN.
- **Failure states** — `failures.mjs` classifies degraded / fatal / quota / corrupt-index conditions.

### Two schema shapes (don't break either)

`make-bundles.mjs` deliberately ships **Dash** (Bash, Lua — a real `searchIndex` table) and **ZDash** (Redis —
normalized Core Data `ztoken/...` tables, no `searchIndex`) bundles so both code paths stay exercised. When
touching the query, the view creation, or the loader, verify against both.

### Electron (`electron/`)

Wraps the same `web/` core in a desktop shell booting under `app://` with the SW + OPFS backend live. Adds
CORS-free feed download routed through a native bridge (`main.js`/`preload.js`/`feeds.js`) into the **shared**
OPFS install pipeline, a tray, and an optional hotkey. The PWA can't fetch most docset feeds directly (hosts
aren't CORS-enabled) and needs a CORS proxy configured in-app; Electron fetches directly.

## Conventions

- The project is **MIT-licensed** (`LICENSE`); source files carry the
  `// Copyright (c) 2026 Waylit` + `// SPDX-License-Identifier: MIT` header. Put it on new files.
  Third-party credits live in `THIRD-PARTY-NOTICES.md` (notably **fzy**, MIT, the origin of `zealScore`).
- Do **not** copy code or comments from the vendored GPL `zeal/` tree into the app. The search core,
  query, ZDash view, and tarix reader are implemented from the **fzy algorithm** and the public
  **Dash `.docset` / feed / tarix formats**, not ported from Zeal's C++. Cite formats/specs, not `*.cpp:NNN`.
- Module style is ESM (`.mjs` for Node-run modules and tests; `package.json` is `"type": "module"`).
- Tests are plain `node`-run scripts (assert-based) except `tarix.test.mjs`, which uses the `node:test` runner.
