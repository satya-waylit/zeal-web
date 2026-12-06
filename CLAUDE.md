# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local-first, installable **web app** (PWA) for browsing docs. Each doc version is **one SQLite "docdb" file**
(search index + gzipped pages + metadata) that the app runs Zeal's fuzzy search query over, ranking with
**`zealScore`** — the one custom SQLite UDF Zeal relies on — entirely in JS + WASM, no native code. Docs reach
the app two ways: a **versioned catalog** on Cloudflare R2, built weekly by CI from DevDocs scrapers
(`pipeline/`), and **local import** of a Dash/ZDash `.docset` folder or `.zip`, converted to docdb. Installed
docs persist offline in OPFS and are served by a Service Worker, so search and reading need no network.

The shipping app lives in **`web/`**. The repo began as a spike proving Zeal's search core can run as a pure
web app; that's done, and it is now a built-out app. Read these in order of authority before non-trivial work:

- **`SPEC.md`** — plan of record: architecture, data model, design system, offline shell, build log (M0–M11),
  open risks. The source comments cross-reference its sections (e.g. "SPEC §5").
- **`ROADMAP.md`** — remaining path to a finished product.
- **`README.md`** — quick tour and run instructions.
- **`web/PERF.md`** — the search performance caveat and the planned custom-WASM fix.
- **`pipeline/README.md`** — the docs build pipeline: running it locally, the R2 layout, overlay scrapers.

> **`zeal/`** is the **vendored upstream Zeal C++/Qt application** (GPL-3.0), kept locally as a behavioural
> reference only — it is *not* part of this app's build, and **none of its code is copied or ported into the
> app** (the app is MIT; see Conventions). Its own `zeal/CLAUDE.md` documents it. When you need to match a
> behaviour, describe the **format/spec** it implements (the Dash `.docset` bundle), not a
> `zeal/*.cpp` line.

## Commands

The package manager is **pnpm** (`pnpm install` first on a fresh checkout or worktree).

```sh
# Unit tests (no browser) — run these first; fast.
pnpm run test:unit
#   individually:
node fuzzy.test.mjs                       # 72/72 zealScore parity vs the fzy reference
node web/docdb.test.mjs                   # docdb single-file format
node web/catalog.test.mjs                 # catalog load, rows, chip states, download verify
node web/docset-convert.test.mjs          # Dash/ZDash .docset -> docdb conversion
node web/import.test.mjs                  # local-import helpers (colorForId)
node pipeline/test/devdocs-to-docdb.test.mjs  # DevDocs output -> docdb
node pipeline/test/versions.test.mjs      # series rules + keep/prune
node pipeline/test/catalog.test.mjs       # catalog model (pipeline side)
node pipeline/test/build.test.mjs         # build CLI, dry run
node pipeline/test/seam.test.mjs          # pipeline run -> catalog -> download -> search
node web/failures.test.mjs                # failure-state classification
node web/a11y-contrast.test.mjs           # WCAG AA contrast of design tokens (both themes)

# Build the test fixtures: Bash, Lua (Dash) + Redis (ZDash) docdbs, import fixtures, catalog fixtures.
pnpm run test:fixtures

# Serve and open the app (localhost is a secure context → SW + OPFS work).
cd web && python3 -m http.server 8080   # or `caddy run` (Caddyfile, faster)
# open http://localhost:8080 — the app starts empty. Use local import, or point it at a catalog:
#   localStorage['zeal-catalog-url'] = 'https://…/catalog.json'

# End-to-end tests (Playwright, Chromium). pretest:e2e builds fixtures automatically.
pnpm run test:e2e                       # all specs under web/tests/
pnpm run test:e2e -- search.spec.mjs    # a single spec file
pnpm run test:e2e -- -g "ranked results" # a single test by title

# Docs build pipeline (see pipeline/README.md).
ZEAL_FAKE_SCRAPER=pipeline/test/fixtures/devdocs/click \
  node pipeline/build.mjs --dry-run --only click --devdocs /tmp/x     # local run, no DevDocs/R2
pnpm run pipeline:build -- --devdocs <devdocs checkout> [--only <doc>] [--dry-run]
```

### Environment quirks (this machine)

- **Playwright browsers aren't published here.** `playwright.config.mjs` auto-discovers a full Chromium in
  `~/.cache/ms-playwright` and points `executablePath` at it (override via `PW_CHROMIUM_PATH` or
  `PLAYWRIGHT_BROWSERS_PATH`). Don't run `playwright install`.
- **`grep` alias is broken** — bare `grep` returns nothing; use `command grep`.
- **Outbound network to doc hosts may be blocked.** `real-docset.spec.mjs` (local import of a real Django
  docset) skips unless a `Django.docset.zip` is present at the repo root or `web/tests/fixtures/`; one is
  already at the root. The pipeline can't scrape live sites from here; use `ZEAL_FAKE_SCRAPER`.
- E2E specs that import/install a docset share OPFS state and **must not run in parallel** (configured).

## Architecture

The whole design rests on one seam: **Zeal serves docset pages over a local HTTP server; that maps 1:1 onto a
Service Worker serving from OPFS.** It is reached through the registry's single
`resolveUrl(docsetId, relPath)`. Keep all docset path→URL construction inside that function;
nothing in `registry.mjs` or `app.js` should build a docset file URL directly.

Layers (all in `web/`):

- **Search core** — `fuzzy.mjs` (`zealScore`, a JS implementation of the **fzy** algorithm, MIT; registered
  as a SQL UDF) + `@sqlite.org/sqlite-wasm`. `search.mjs` adds a result-preserving `LIKE`-subsequence
  pre-filter that shrinks the row set before the per-row UDF runs (cuts JS↔WASM boundary cost ~5–7×; see
  PERF.md). The fuzzy query (`FUZZY_SQL`) lives in `registry.mjs`, built over the `searchIndex` schema.
- **Registry** — `registry.mjs`: discovers installed docs from the OPFS manifest (never a browser FS scan),
  opens each docdb in sqlite-wasm, registers the UDF per connection, and runs the query per enabled doc
  version, **merging** results re-sorted by score. Each version is its own entry labelled "<name> <version>";
  results carry a `.ver` badge when several versions of a doc are installed. Identity (name, version, color,
  icon) comes from the docdb's `meta`, never from a symbol's path.
- **Storage / serving** — `docdb.mjs` (the single-file docdb format: `meta`, `searchIndex`, gzipped `files`),
  `opfs.mjs` (`installDocDb` writes `docsets/<id>/doc.docdb` + a manifest entry; `clearLegacy` removes
  pre-docdb installs once, with a notice), `sw.js` (precaches the app shell, serves doc files from OPFS).
- **Acquisition** — two paths into **one install** (`opfs.installDocDb`): `catalog.mjs` +
  `config.mjs` (fetch the versioned `catalog.json` from `DEFAULT_CATALOG_URL` or the
  `localStorage['zeal-catalog-url']` override, build one row per doc with one chip per version, download and
  verify a `.docdb`) and `import.mjs` + `docset-convert.mjs` (pick a `.docset` folder or drop a zipped one;
  convert Dash or ZDash to docdb). Updates are never automatic: a republished build shows "update available".
- **UI** — `index.html` + `app.js` (the bulk of the app) + `content.js` + `styles.css`. Three-pane,
  keyboard-driven: rail (docsets + type facets), results (fuzzy-highlighted, Dash type sigils), reader (the
  docset's **real HTML** in a sandboxed iframe, with a theme/nav bridge). The catalog dialog lists one row per doc with version chips (sizes shown,
  a storage check before download, an "Installed" section). Platform-native font stacks (no
  web fonts), light/dark following the OS — sqlite-wasm is **vendored** under `web/vendor/`, no CDN.
- **Failure states** — `failures.mjs` classifies degraded / fatal / quota / corrupt-index conditions.

### Two schema shapes in local import (don't break either)

The installed format is always docdb (a Dash-shaped `searchIndex`), but **local import must keep handling both
input schemas**: **Dash** (a real `searchIndex` table) and **ZDash** (normalized Core Data `ztoken/...` tables,
no `searchIndex`), which `docset-convert.mjs` flattens into the Dash shape at import time. `make-bundles.mjs`
builds Bash and Lua (Dash) and Redis (ZDash) docdb **test fixtures only**; the app ships and seeds no docs.
When touching the query or the converter, verify against both.

### Pipeline (`pipeline/`)

Runs in CI (`.github/workflows/docsets.yml`: weekly + manual dispatch), never in the browser. It runs
`freeCodeCamp/devdocs` scrapers from a checkout, plus our own **overlay scrapers** (`pipeline/overlay/`, e.g.
`crispy_forms`) copied in for recipes flagged `"overlay": true`, then repacks the output into one docdb per doc
version and uploads to **Cloudflare R2**: a public bucket (`R2_BUCKET`) holding `catalog.json` and `docs/`, and an
optional private `R2_ARCHIVE_BUCKET` for raw archives.

- `docs.json` — the recipes (doc, DevDocs scraper name, series rule, `keep`, EOL source, color, icon).
- `versions.mjs` — series rules (`major` / `minor` / `none`); keep the newest 3 plus any version still
  supported per endoflife.date.
- `catalog.mjs` — the catalog model; `devdocs-to-docdb.mjs` — DevDocs output → docdb (reuses `web/docdb.mjs`);
  `r2.mjs` — upload; `build.mjs` — the CLI. A failed doc is skipped and reported, never fatal to the run.
- `DEFAULT_CATALOG_URL` in `web/config.mjs` is `''` until the owner sets the R2 URL.
- Details: `pipeline/README.md`.

## Conventions

- The project is **MIT-licensed** (`LICENSE`); source files carry the
  `// Copyright (c) 2026 Waylit` + `// SPDX-License-Identifier: MIT` header. Put it on new files.
  Third-party credits live in `THIRD-PARTY-NOTICES.md` (notably **fzy**, MIT, the origin of `zealScore`).
- Do **not** copy code or comments from the vendored GPL `zeal/` tree into the app. The search core,
  query, and ZDash conversion are implemented from the **fzy algorithm** and the public
  **Dash `.docset` format**, not ported from Zeal's C++. Cite formats/specs, not `*.cpp:NNN`.
- Do **not** copy code from DevDocs (MPL-2.0). DevDocs is run as a CI tool only and is not shipped; our overlay
  scrapers are new files written against its public scraper API.
- Module style is ESM (`.mjs` for Node-run modules and tests; `package.json` is `"type": "module"`).
- Tests are plain `node`-run scripts (assert-based), listed in `package.json`'s `test:unit`.
