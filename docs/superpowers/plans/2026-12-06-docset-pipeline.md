# Self-built docsets Implementation Plan

**Problem:** zeal-web gets its docs from Kapeli feeds that the browser can't fetch without a proxy.
We want our own DevDocs-based builds, in several versions, installed as one file each.

**How it works:** The work ships in three phases, each a separate PR that leaves the app working.
**Phase 1** introduces the single-file doc format and switches the app over to it: search, the
reader and local import all read one SQLite file per installed doc, and the built-in seeded docs
and old storage layout go away. **Phase 2** adds the build pipeline: a weekly CI job runs DevDocs'
scrapers, turns each scraped doc into one of those files on the CI machine, and uploads it with a
catalog to Cloudflare R2. **Phase 3** points the app's catalog at that R2 catalog (version chips,
"update available", size and storage checks) and removes the Kapeli feeds, the proxy setting and
Electron. The browser never scrapes or converts anything except a local import.

## Decisions you're approving

- Phase order: format first, pipeline second, catalog UI last (alternative: pipeline first, which
  would publish files nothing can read yet).
- The new file keeps the exact search table the app already queries, so the fuzzy search code is
  unchanged (alternative: a new schema plus a rewritten query).
- An installed doc is opened fully into memory, as imported docs already are today (alternative:
  read it from storage page-by-page via a worker; less memory, much more code). See Risks.
- Pages are compressed one by one inside the file with the browser's built-in gzip (alternative:
  compress the whole file on the wire only; simpler, but larger in storage).
- DevDocs' entry types (its section names, e.g. "Commands", "Tutorial") are shown as-is in the
  Types filter; they don't map to Dash's Class/Function sigils, which fall back to a generic glyph
  (alternative: hand-written per-doc type mappings).
- Pages get our own reader stylesheet with light and dark themes, written fresh rather than taken
  from DevDocs (alternative: reuse DevDocs' MPL stylesheets with a notice).
- The pipeline tracks DevDocs' main branch each week and records the commit in every file
  (alternative: pin a commit and bump it by hand; more stable, staler).
- Support timelines come from endoflife.date where it lists the project (alternative: hand-listed
  support dates per recipe).
- Tests install fixture docs by writing them into browser storage before the app boots, not via
  any test-only code in the app (alternative: a hidden test hook in the app).

## Open questions

- What public address should serve the catalog and files: an R2 custom domain such as
  `docs.<your-domain>`, or R2's default `*.r2.dev` address? — The plan keeps it in one config
  value; it only needs a value before phase 3 ships.
- DevDocs already has scrapers for some still-supported older versions (Django 4.2 LTS, older
  Python 3.x). Build those from the start, or strictly latest-only at first? — The plan builds
  latest only and adds them when the support rule asks; answering "from the start" is a one-line
  change to the version rule.

## What changes for users

- Phase 1: a fresh install opens empty with a prompt to add docs; previously installed docs are
  cleared once, with a notice. Imports and Kapeli installs keep working, in the new format.
- Phase 3: the catalog shows our docs with version chips, sizes and "update available"; results
  and the sidebar show versions; Kapeli feeds, the proxy setting and the desktop app are gone.

## Touches shared or legacy code

- `electron/` and its smoke test — removed in phase 3; desktop users lose tray and hotkey.
- `make-bundles.mjs` — now writes test fixtures in the new format only; `web/docsets/` stops
  being served, so `python3 -m http.server` shows an empty app until docs are added.
- `sw.js` — precache list shrinks; the docset mount serves whole files only.
- `package.json` scripts, `playwright.config.mjs` — fixture build step changes.
- `SPEC.md`, `ROADMAP.md`, `README.md`, `CLAUDE.md`, `docs/USER_GUIDE.md`,
  `THIRD-PARTY-NOTICES.md` — rewritten where they describe feeds, seeding or Electron.

## Risks

- A doc site redesign breaks that doc's DevDocs scraper; the weekly run skips it and reports.
- Large docs (Python, MDN JavaScript) held fully in memory across several enabled versions may
  strain low-memory devices.
- Users lose previously installed docs at the phase 1 update.
- Scraping can't be exercised from the dev machine (DevDocs and doc sites are unreachable there);
  phase 2's first real run happens in CI.

<details>
<summary>Agent notes</summary>

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Tech Stack:** ESM JavaScript, `@sqlite.org/sqlite-wasm` (browser + node), Node ≥ 22.5
(`node:sqlite` in fixture builders), Playwright (Chromium), DevDocs (Ruby, Thor) in CI only,
`@aws-sdk/client-s3` for R2 uploads, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-06-docset-pipeline-design.md`

## Global Constraints

- Every new source file starts with `// Copyright (c) 2026 Waylit` + `// SPDX-License-Identifier: MIT`.
- No code or comments copied from `zeal/` (GPL) or from DevDocs' repo (MPL); DevDocs is run as a
  tool in CI only, and our overlay scrapers are new files.
- Docset URLs are built only in the registry's `resolveUrl`.
- The fuzzy query `FUZZY_SQL` text is not changed.
- No third-party code or assets loaded at runtime; vendored files only.
- Unit tests: plain `node` assert scripts, added to `npm run test:unit`.
- Bare `grep` is broken on this machine: use `command grep`. Don't run `playwright install`.
- Each phase ends with all of `npm run test:unit` and `npm run test:e2e` passing.

## Review Focus

1. A docdb whose index rows point at a page missing from `files` → reader shows "Couldn't load
   this page", no crash. Test in Task 3.
2. Import of a ZDash `.docset` with a WAL-mode `.dsidx` → converts and searches. Test in Task 2.
3. Catalog fetch fails (offline / R2 down) → catalog says it can't reach the catalog; installed
   docs still work. Test in Task 9.
4. Download interrupted or bytes fail the checksum → nothing written, version stays disabled, retry
   offered. Test in Task 9.
5. A DevDocs page link to another page with a fragment (`../api#click.command`) → opens that page
   at the anchor. Test in Task 5 (converter) and Task 3 (reader navigation).

## File Structure

- `web/docdb.mjs` (new) — the file format: build, open, read a page, gzip helpers. Engine-agnostic.
- `web/docset-convert.mjs` (new) — `.docset` bundle (Dash or ZDash) → docdb input; used by import
  in the browser and by fixture builders in node.
- `web/registry.mjs` — opens docdb files; ZDash/WAL code moves to `docset-convert.mjs`.
- `web/opfs.mjs` — install/remove one file per doc; legacy cleanup; seeding removed.
- `web/app.js` — reader reads pages from the docset's db; empty state; legacy notice; phase 3 catalog.
- `web/docpack.mjs`, `web/tarix.mjs`, `web/vendor/indexed-tar.mjs` — deleted (phase 1).
- `web/feeds.mjs`, `web/catalog.json`, `electron/` — deleted (phase 3).
- `web/doc.css` (new) — reader stylesheet for DevDocs pages, light + dark.
- `pipeline/` (new) — `docs.json` recipes, `devdocs-to-docdb.mjs`, `versions.mjs`,
  `catalog.mjs`, `build.mjs` (CLI), `r2.mjs`, `overlay/` (our Ruby scrapers), `test/` + fixtures.
- `.github/workflows/test.yml`, `.github/workflows/docsets.yml` (new).
- `web/tests/helpers.mjs` — `installFixtures(page, ids)`.

---

## Phase 1 — single-file format in the app

### Task 1: docdb format module

**Files:** Create `web/docdb.mjs`, `web/docdb.test.mjs`; delete `web/docpack.mjs`,
`web/docpack.test.mjs`; modify `package.json` (`test:unit`).

**Interfaces:**
- Produces:
  - `export const DOCDB_FORMAT = 1`
  - `export async function buildDocDb(sqlite3, { meta, entries, files }) -> Promise<Uint8Array>`
    — `meta`: flat object of strings (required keys `id`, `name`; optional `doc`, `version`,
    `release`, `color`, `icon`, `source`, `devdocs_commit`, `built_at`, `attribution`);
    `entries`: `[{ name, type, path, fragment|null }]`; `files`: `[{ path, data: Uint8Array }]`.
  - `export function openDocDb(sqlite3, bytes) -> { db, meta, format, readFile(path) -> Promise<Uint8Array|null>, close() }`
  - `export async function gzip(bytes)`, `export async function gunzip(bytes)` (CompressionStream).
- Schema: `meta(key TEXT PRIMARY KEY, value TEXT)` with `format` written by `buildDocDb`;
  `searchIndex(id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT)`;
  `files(path TEXT PRIMARY KEY, body BLOB)` with every body gzipped. `readFile` tries exact path,
  then `COLLATE NOCASE`, and gunzips.

- [ ] **Step 1: Write `web/docdb.test.mjs`** — round trip: build with 2 entries + 2 files, open:
  `meta.name` matches, `format === 1`, `SELECT count(*) FROM searchIndex` is 2, `readFile` of a
  stored path returns the original bytes, a case-different path still hits, a missing path returns
  `null`, and a stored body is smaller than a 10 KB repetitive input. Opening bytes without a
  `meta.format` row throws `/not a docdb/`.
- [ ] **Step 2:** `node web/docdb.test.mjs` → fails (module missing).
- [ ] **Step 3:** Implement; reuse docpack's deserialize pattern (`SQLITE_DESERIALIZE_RESIZEABLE |
  FREEONCLOSE`) and export via `sqlite3_js_db_export`. Delete docpack files.
- [ ] **Step 4:** `node web/docdb.test.mjs` → all pass; update `test:unit` to run it instead of docpack.
- [ ] **Step 5: Commit** `feat: add single-file docdb format`

### Task 2: convert `.docset` bundles to docdb

**Files:** Create `web/docset-convert.mjs`, `web/docset-convert.test.mjs`; modify `web/registry.mjs`
(remove `ZDASH_VIEW_SQL`, `normalizeWalHeader`, schema detection — moved here).

**Interfaces:**
- Consumes: `buildDocDb` (Task 1).
- Produces: `export async function docsetToDocDb(sqlite3, { meta, entries }) -> Promise<Uint8Array>`
  — `meta`/`entries` exactly as `import.mjs` `collectFromFiles` returns them. Reads the `.dsidx`
  entry at `meta.index`, normalizes a WAL header, builds the ZDash view when there is no
  `searchIndex`, reads `name,type,path,fragment` (fragment `NULL` when the column is absent), strips
  `<dash_entry_*>` markers from path and fragment, and stores every file under `meta.documents`
  with that prefix removed. Writes `source: 'import'`.

- [ ] **Step 1: Test** with in-memory bundles built in the test: a Dash bundle (no `fragment`
  column) converts and `searchIndex` rows equal the source rows with `fragment` null; a ZDash
  bundle converts to the same four columns; a WAL-header Dash `.dsidx` (bytes 18–19 set to 2)
  converts; a path `<dash_entry_name=x>a/b.html` is stored as `a/b.html`; `readFile('a/b.html')`
  returns the page.
- [ ] **Step 2:** run → fails. **Step 3:** implement. **Step 4:** run → passes; add to `test:unit`.
- [ ] **Step 5: Commit** `feat: convert Dash and ZDash bundles to docdb`

### Task 3: registry, storage and reader on docdb

**Files:** Modify `web/registry.mjs`, `web/opfs.mjs`, `web/app.js`, `web/sw.js`, `web/index.html`
(if it references removed modules); delete `web/tarix.mjs`, `web/tarix.test.mjs`,
`web/vendor/indexed-tar.mjs`, `web/tests/tarix.spec.mjs`, `web/tests/fixtures/make-tarix-fixture.mjs`.

**Interfaces:**
- Consumes: `openDocDb`, `docsetToDocDb`.
- Produces:
  - OPFS layout: `docsets/index.json` `{ docsets: [meta] }` where each meta has `docdb: 1`; file at
    `docsets/<id>/doc.docdb`. Registry fetches it through `resolveUrl(id, 'doc.docdb')`.
  - `Docset.readFile(relPath) -> Promise<Uint8Array|null>` (delegates to the open docdb).
  - `opfs.installDocDb(meta, bytes)`, `opfs.removeDocset(id)` (exists), and
    `opfs.clearLegacy() -> Promise<string[]>` (removes every manifest entry without `docdb` and its
    directory; returns removed names).
  - `meta.documents` is `''` for docdb docsets; `pathToUrl` must not produce a leading `/`.
- Behaviour: import (`importCollected`) and the Kapeli feed install call `docsetToDocDb` then
  `installDocDb`; the tarix install path is removed (feeds marked tarix extract fully). The reader
  and `assembleDoc` read pages and assets via `ds.readFile`; the pack cache and `fetchSw` page path
  go. SW precache drops `docpack.mjs`, `tarix.mjs`, `vendor/indexed-tar.mjs`, adds `docdb.mjs` and
  `docset-convert.mjs`; bump `CACHE_VERSION`; remove the origin-fallback (`fetchOriginDoc`).

- [ ] **Step 1: Update `web/tests/import.spec.mjs`** to assert after a zip import that
  `docsets/<id>/doc.docdb` exists in OPFS (via `page.evaluate`) and no `Contents/` directory does;
  then open the imported symbol and assert the reader frame shows the fixture page text.
- [ ] **Step 2: Add `web/tests/reader-missing.spec.mjs`**: import a fixture whose index points at a
  missing page; opening it shows "Couldn't load this page".
- [ ] **Step 3: Add to `web/tests/reader-theme.spec.mjs`** (or a new spec): clicking an in-page
  link to another entry with `#frag` opens that entry (Review Focus 5).
- [ ] **Step 4:** `npm run test:e2e -- import.spec.mjs reader-missing.spec.mjs` → fail.
- [ ] **Step 5:** Implement. **Step 6:** both specs pass.
- [ ] **Step 7: Commit** `feat: store and read installed docs as one docdb file`

### Task 4: drop seeding; fixtures, empty state, legacy notice

**Files:** Modify `make-bundles.mjs` (output `web/tests/fixtures/docdb/{bash,lua,redis}.docdb`
via `docsetToDocDb` under node with sqlite-wasm; stop writing `web/docsets/`), `web/opfs.mjs`
(delete `seedIndex`, `seedDocuments`, `isSeeded`), `web/app.js` (boot: `clearLegacy`, empty
state, notice; delete `listBundleFiles`, dev-server seeding), `web/registry.mjs` (delete
`defaultResolveUrl`; with no SW/OPFS the app shows the existing degraded notice and an empty
registry), `web/tests/helpers.mjs`, `package.json` (`pretest:e2e` also runs `make-bundles.mjs`),
`.gitignore`, every spec that relied on seeded docs.

**Interfaces:**
- Produces: `export async function installFixtures(page, ids = ['bash','lua','redis'])` in
  `helpers.mjs` — goes to `/`, writes each `web/tests/fixtures/docdb/<id>.docdb` (fetched from the
  test server) and the manifest into OPFS with `page.evaluate`, reloads, waits for `#q` enabled.
- Empty-state copy (exact): heading "No docs yet", body "Add documentation to start searching.",
  button "Browse docs" (opens the catalog dialog).
- Legacy notice copy (exact), shown once via `addBanner` when `clearLegacy` removed anything:
  "Your installed docs were cleared by an update. Add them again from Browse docs."

- [ ] **Step 1: Update `boot.spec.mjs`**: fresh profile shows "No docs yet"; after
  `installFixtures`, dbstat reads `3 docsets`. **Add `legacy.spec.mjs`**: write an old-layout
  manifest entry into OPFS, reload, assert the legacy notice once and an empty manifest; reload
  again, no notice.
- [ ] **Step 2:** Switch `search`, `facets`, `keyboard`, `a11y`, `offline`, `reader-theme`,
  `failure-ux`, `catalog` specs to call `installFixtures` before asserting; Redis (ZDash) results
  must still appear in `search.spec.mjs`.
- [ ] **Step 3:** run all e2e → the new assertions fail. **Step 4:** implement.
- [ ] **Step 5:** `npm run test:unit && npm run test:e2e` → all pass.
- [ ] **Step 6: Commit** `feat: start empty, install fixtures in tests, clear legacy docs`

---

## Phase 2 — the pipeline

### Task 5: DevDocs output → docdb

**Files:** Create `pipeline/devdocs-to-docdb.mjs`, `pipeline/test/devdocs-to-docdb.test.mjs`,
`pipeline/test/fixtures/devdocs/click/{meta,index,db}.json`, `web/doc.css`.

**Interfaces:**
- Consumes: `buildDocDb`.
- Produces: `export async function devdocsToDocDb(sqlite3, dir, { doc, version, color, icon, devdocsCommit }) -> Promise<{ bytes, meta }>`
  — reads DevDocs' `meta.json` (`name`, `slug`, `release`, `links`), `index.json` (`entries:[{name,path,type}]`),
  `db.json` (`{ pagePath: html }`). Each page is stored as `<pagePath>.html`: a full HTML document
  with `<link rel="stylesheet" href="<relative>/_zeal/doc.css">`, the page HTML in
  `<main class="_zeal-doc">`, and an attribution footer from DevDocs' attribution text. `doc.css`
  is stored at `_zeal/doc.css`. Entry `path` `a/b#frag` becomes path `a/b.html`, fragment `frag`.
  Same-doc relative links in page HTML (`href` without scheme, without `.html`) get `.html`
  inserted before any `#`. Meta: `id: "<doc>@<version>"`, `source: "devdocs"`.
- `web/doc.css`: readable defaults for DevDocs partials (headings, `pre`, `code`, tables, notes),
  light by default and dark under `[data-theme=dark]`; no web fonts.

- [ ] **Step 1: Fixture:** a 3-page click output (one page linking `../api#click.command`,
  one entry type "Commands").
- [ ] **Step 2: Test:** entry count matches `index.json`; `api#click.command` → path `api.html`,
  fragment `click.command`; stored page contains `href="../api.html#click.command"` and the
  stylesheet link; `_zeal/doc.css` present; `meta.id === 'click@8'`; `meta.release` from fixture.
- [ ] **Step 3:** run → fails. **Step 4:** implement. **Step 5:** passes; add to `test:unit`.
- [ ] **Step 6: Commit** `feat(pipeline): convert DevDocs output to docdb`

### Task 6: recipes, version rule and catalog model

**Files:** Create `pipeline/docs.json`, `pipeline/versions.mjs`, `pipeline/catalog.mjs`,
`pipeline/test/versions.test.mjs`, `pipeline/test/catalog.test.mjs`.

**Interfaces:**
- `docs.json`: `[{ doc, name, devdocs, series, keep, eol, color, icon }]` with `series` one of
  `"major" | "minor"`, `keep` default 3, `eol` an endoflife.date product slug or `null`. Initial:
  htmx (major), django-crispy-forms (major, overlay scraper `crispy_forms`), celery (minor),
  click (major), python (minor, eol `python`), django (minor, eol `django`), javascript (MDN
  scraper, series `"none"` → version `"latest"`), bash, lua, redis, go, rust, postgresql (series
  per project: bash/lua/postgresql/go/rust `minor` except postgresql `major`, redis `minor`).
- `export function seriesOf(release, rule) -> string` — `"5.7.0","minor"` → `"5.7"`;
  `"2.0.10","major"` → `"2"`; any release with `"none"` → `"latest"`; leading `v` stripped.
- `export function planAction(published, built) -> 'new' | 'republish' | 'skip'` — `published` is
  the catalog version entry or undefined; `republish` when `built.release` differs or
  `built.format > published.format`.
- `export function compareVersions(a, b) -> number` — numeric compare by dot segment
  (`"5.10"` > `"5.9"`); `"latest"` sorts highest.
- `export function prune(versions, { keep, supported }) -> { keep: [], drop: [] }` — newest `keep`
  by `compareVersions` plus any version in `supported` (a set of series).
- `export function supportedSeries(eolCycles, today) -> Set<string>` — cycles whose `eol` is
  `false` or a date after `today`.
- Catalog JSON (`catalog.json` at the bucket root): `{ format: 1, generated, docs: [{ doc, name,
  color, icon, versions: [{ id, version, release, url, size, sha256, published, docdbFormat }] }] }`;
  `export function upsertVersion(catalog, recipe, versionEntry)`, `export function removeVersion(catalog, doc, version)`.

- [ ] **Step 1: Tests** for each function with the examples above, plus: prune keeps 4 when one
  older series is supported; `planAction` skips identical release + format.
- [ ] **Step 2:** fail. **Step 3:** implement. **Step 4:** pass; add to `test:unit`.
- [ ] **Step 5: Commit** `feat(pipeline): recipes, version rule and catalog model`

### Task 7: build CLI, R2 upload and CI

**Files:** Create `pipeline/build.mjs`, `pipeline/r2.mjs`, `pipeline/overlay/lib/docs/scrapers/crispy_forms.rb`
(+ filters if needed), `pipeline/test/build.test.mjs`, `.github/workflows/test.yml`,
`.github/workflows/docsets.yml`, `pipeline/README.md`; modify `package.json` (devDependency
`@aws-sdk/client-s3`, script `pipeline:build`).

**Interfaces:**
- `node pipeline/build.mjs --devdocs <checkout> [--only <doc>] [--dry-run]` — for each recipe:
  copy `overlay/` into the checkout, run `bundle exec thor docs:generate <devdocs-slug> --force`
  in the checkout, convert with `devdocsToDocDb`, compute `seriesOf`, fetch support cycles from
  `https://endoflife.date/api/<eol>.json` when the recipe has `eol` (a fetch failure means "no
  extra supported versions", not a failed doc), `planAction` against the
  catalog read from R2, upload `docs/<doc>/<version>/<id>.docdb` and archive the raw DevDocs output
  as `archive/<doc>/<version>/<release>.tar.gz` (private prefix), then `upsertVersion`, apply
  `prune` (dropped versions are removed from the catalog only; files stay), and upload
  `catalog.json` last. A failing doc is logged and skipped; the process exits non-zero only if every
  doc failed. `--dry-run` writes to `./out/` instead of R2.
- `r2.mjs`: `getJson(key)`, `put(key, bytes, contentType, cacheControl)`; credentials from env
  `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. `catalog.json` gets
  `Cache-Control: no-cache`; `.docdb` gets `public, max-age=31536000, immutable` (republishes use
  a new `<id>` file name suffix with the release, e.g. `celery@5.7-5.7.1.docdb`).
- `test.yml`: on PR and push to `main`, Node 22, `npm ci`, `npm run test:unit`, `npm run test:e2e`
  (Chromium from `npx playwright install chromium` in CI only).
- `docsets.yml`: weekly cron + `workflow_dispatch` (input `only`); checks out
  `freeCodeCamp/devdocs` main into `devdocs/`, sets up Ruby per its `.ruby-version` with bundler
  cache, runs `npm run pipeline:build -- --devdocs devdocs`.

- [ ] **Step 1: Test `build.test.mjs`** with a fake `runScraper` (injected) that copies the click
  fixture and an in-memory store in place of R2: first run → one `new` upload and a catalog with
  `click@8`; second run with same fixture → no uploads; fixture release bumped → `republish`; a
  scraper that throws for one doc → other docs still publish, exit code 0.
- [ ] **Step 2:** fail. **Step 3:** implement with `runScraper` and the store as injectable
  dependencies of an exported `run(opts)`. **Step 4:** pass; add to `test:unit`.
- [ ] **Step 5:** `node pipeline/build.mjs --dry-run --only click --devdocs <fake>` with the fake
  scraper env flag → `out/catalog.json` lists `click@8`.
- [ ] **Step 6: Commit** `feat(pipeline): build CLI, R2 upload and CI workflows`

---

## Phase 3 — catalog, versions and removals

### Task 8: remove Kapeli feeds, proxy and Electron

**Files:** Delete `web/feeds.mjs`, `web/feeds.test.mjs`, `web/catalog.json`, `electron/`,
`web/tests/electron-smoke.spec.mjs`; modify `web/app.js` (remove feed install, proxy,
`nativeBridge`, add-by-URL), `web/sw.js` (precache), `package.json`, `web/tests/catalog.spec.mjs`.

- [ ] **Step 1:** Update `catalog.spec.mjs`: the dialog has no "CORS proxy" text and no feed URL field.
- [ ] **Step 2:** fail. **Step 3:** remove. **Step 4:** unit + e2e pass.
- [ ] **Step 5: Commit** `chore: remove Kapeli feeds, CORS proxy and Electron shell`

### Task 9: versioned catalog in the app

**Files:** Create `web/config.mjs`, `web/catalog.mjs`, `web/catalog.test.mjs`,
`web/tests/fixtures/catalog/catalog.json` (+ the fixture docdb files it points at); modify
`web/app.js`, `web/styles.css`, `web/registry.mjs`, `web/tests/catalog.spec.mjs`.

**Interfaces:**
- `config.mjs`: `export const DEFAULT_CATALOG_URL` (owner's open question; tests override with
  `localStorage['zeal-catalog-url']`).
- `catalog.mjs`: `export async function loadCatalog(url, fetchImpl)` (throws on non-OK / bad
  JSON); `export function catalogRows(catalog, installedMetas) -> [{ doc, name, color, icon,
  chips: [{ id, version, state: 'off'|'on'|'update', size }] }]`; `export async function
  downloadVersion(entry, fetchImpl) -> Uint8Array` (verifies `sha256` with `crypto.subtle`, throws
  on mismatch).
- Installed meta gains `doc`, `version`, `release`, `catalogUrl`. Registry `Docset.label` is
  `"<name> <version>"` when `version` is set, else `name`; the rail and the reader header use it;
  result rows show a `.ver` badge with the version when more than one version of that doc is
  installed.
- UI (the existing dialog): sections "Docs" (one row per catalog doc: icon, name, chips; an
  `update` chip has a dot and the row shows an "Update" button), "Add from local files"
  (unchanged), footer storage line. Clicking an `off` chip: if `size` exceeds
  `quota - usage` from `opfs.estimate()`, toast "Not enough storage for <name> <version>
  (<size> needed)" and stop; else download, `installDocDb`, `registry.addDocset`. Clicking an `on`
  chip removes it. Catalog load failure shows "Can't reach the docs catalog. Installed docs still
  work." with a Retry button.
- Download failure toast: "Couldn't download <name> <version>. Try again." and the chip stays off.

- [ ] **Step 1: Unit tests** (`catalog.test.mjs`): `catalogRows` marks installed same-release as
  `on`, older release as `update`, absent as `off`; `downloadVersion` rejects a sha mismatch.
- [ ] **Step 2: E2E** (`catalog.spec.mjs`, catalog URL pointed at the fixture): enable two
  versions of one fixture doc → rail shows both labels and results show version badges; disable
  one → it disappears; fixture with a newer release → chip shows update and "Update" replaces it;
  catalog URL 404 → error text + Retry, fixtures installed earlier still searchable; corrupted
  docdb (sha mismatch) → failure toast, nothing installed; quota mock too small → storage toast.
- [ ] **Step 3:** fail. **Step 4:** implement. **Step 5:** unit + e2e pass.
- [ ] **Step 6: Commit** `feat: versioned docs catalog with updates`

### Task 10: documentation

**Files:** `README.md`, `SPEC.md` (architecture, acquisition, build log entry M12), `ROADMAP.md`,
`CLAUDE.md` (commands, architecture, Electron section removed, pipeline section added),
`docs/USER_GUIDE.md` ("Adding docs"), `THIRD-PARTY-NOTICES.md` (DevDocs, MPL-2.0, build-time tool;
per-doc attribution travels in each file), `web/tests/README.md`.

- [ ] **Step 1:** Update each file; remove references to feeds, proxy, tarix, seeding, Electron.
- [ ] **Step 2:** `command grep -rniE "tarix|cors proxy|electron|seedIndex|kapeli" --include=*.md .`
  outside `zeal/` and `docs/superpowers/` → only intentional historical mentions in SPEC's build log.
- [ ] **Step 3: Commit** `docs: describe the DevDocs pipeline and versioned catalog`

</details>
