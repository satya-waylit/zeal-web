# Zeal Web

A local-first, installable **web app** for browsing programming docs. Each doc
version is **one SQLite file** (a "docdb": search index, gzipped pages, metadata).
The app runs the standard docset fuzzy-search query over it and ranks results with
**`zealScore`** — a SQLite UDF implementing the **fzy** fuzzy matcher (MIT) —
entirely in JavaScript + WASM, with no native code. Docs are stored offline (OPFS)
and served by a Service Worker, so search and reading need no network.

It began as a spike answering the question that looked hardest — *can Zeal's search
core run as a pure web app?* It can, bit-for-bit (see [Foundations](#foundations)).
That's no longer the question; this is now a working app, built out across storage,
offline shell, acquisition, and lifecycle. What's left to call it a finished
product is tracked in **[ROADMAP.md](./ROADMAP.md)**.

> **[SPEC.md](./SPEC.md)** is the plan of record — architecture, data model,
> design system, the offline shell, the build log (M0–M13), and open risks.
> **[ROADMAP.md](./ROADMAP.md)** is the path from here to product. This README is
> the quick tour.

## What it does

- **One search query over every doc** — the same `searchIndex` shape, the same
  `WHERE score > 0` alias trick, on `sqlite-wasm`. Imported Dash (`searchIndex`
  table) and ZDash (Apple Core Data) docsets are both converted to docdb on import.
- **Fuzzy ranking via fzy** — `zealScore` implements the fzy matcher in JS and is
  registered as a SQL UDF, so the standard search query runs unchanged. The live
  result highlight is driven by the real match positions.
- **Three-pane, keyboard-driven UI** — rail (docsets + type facets), results
  (fuzzy-highlighted, with Dash-style type sigils), reader (the docset's real HTML
  in a sandboxed frame). Light/dark theme that respects the OS. Platform-native
  fonts — the OS mono font for code identifiers, the OS UI font for prose.
- **Installable, fully offline PWA** — docdb files persist in OPFS; a Service
  Worker serves them (Zeal's local HTTP server analogue) and precaches the app
  shell. No CDN, no web fonts; sqlite-wasm is vendored.
- **Get docs two ways** — **browse the catalog**: one row per doc with a chip per
  version, sizes shown up front and a storage check before download, "update
  available" when a version is republished (never automatic); or **import from
  disk** (pick a `.docset` folder, or drop a zipped one), converted to the same
  single-file format. Search covers every enabled version; results show a version
  badge when a doc has several installed.
- **Manage docs** — enable, update and remove per version, with storage usage
  shown. The app starts empty and points at the catalog.
- **A build pipeline** — [`pipeline/`](./pipeline/README.md) runs DevDocs scrapers
  in CI (weekly), repacks each doc version into a docdb, and publishes them with a
  `catalog.json` to Cloudflare R2.

## Architecture at a glance

```
UI (three-pane)            app.js · content.js · styles.css
  reader = sandboxed iframe over the docset's real HTML (theme/nav bridge)
Search core                fuzzy.mjs (zealScore) + sqlite-wasm, per-docset, merged
Registry                   registry.mjs — one entry per doc version, the resolveUrl seam
Storage / serving          docdb.mjs (one-file format) · opfs.mjs (persist) · sw.js (serve from OPFS)
Acquisition                catalog.mjs (versioned catalog → download a .docdb)
                           import.mjs + docset-convert.mjs (.docset/.zip → docdb)
                           → both install through opfs.installDocDb
Pipeline (CI, not in app)  pipeline/ — DevDocs scrapers → docdb files + catalog.json → R2
```

The seam that makes this work: Zeal serves docset pages over a local HTTP server;
that maps 1:1 onto a Service Worker serving from OPFS, reached through the
registry's single `resolveUrl`.

## Run it

```sh
pnpm install

# 1. Unit tests (no browser).
pnpm run test:unit            # fuzzy parity, docdb, catalog, converter, pipeline, failures, contrast

# 2. Build the test fixtures (Bash/Lua/Redis docdbs, import + catalog fixtures).
pnpm run test:fixtures        # the app itself ships no docs; these are for tests only

# 3. Serve web/ over http and open it (localhost is a secure context → SW + OPFS).
cd web && python3 -m http.server 8080      # or: caddy run (see Caddyfile, faster)
# open http://localhost:8080
#   the app starts empty. Add docs from "Get & manage": the catalog (needs a
#   catalog URL, see below) or a local .docset folder / .zip.

# 4. End-to-end tests (Playwright).
pnpm run test:e2e             # builds the fixtures first, then runs every spec
#   (real-docset.spec.mjs skips unless a real Django.docset.zip is present —
#    drop one at the repo root or web/tests/fixtures/ to run it.)

# 5. The docs pipeline (see pipeline/README.md).
pnpm run pipeline:build -- --devdocs <devdocs checkout> --dry-run --only click
```

> The catalog URL is `DEFAULT_CATALOG_URL` in `web/config.mjs`. It stays empty in
> the source; the deploy fills it in from the `CATALOG_URL` variable (below). To try
> a catalog locally, set `localStorage['zeal-catalog-url']` to a `catalog.json` URL.
> Importing from disk needs no network or catalog at all.

## CI and deployment

- **`ci.yml`** runs the unit tests, builds the site, checks the Wrangler config
  (`wrangler deploy --dry-run`) and runs the e2e suite, on every pull request.
- **`deploy.yml`** runs on every push to main: it calls `ci.yml`, then deploys the app
  to Cloudflare Workers (`wrangler.jsonc`) from the **`release`** environment, which only
  main can deploy to. The app is static assets; a small script (`worker/index.mjs`) serves
  `/catalog.json` and `/docs/*` read-only from the private docs bucket, so the app and its
  catalog share one origin (no public bucket, no CORS).
- **`docsets.yml`** (weekly, or by hand) builds the docs and publishes them to R2, also
  from `release` (see [`pipeline/README.md`](./pipeline/README.md)).
- **`zizmor.yml`** audits the workflows when they change.

`pnpm run build:site` writes the deployable site to `dist/site`: the tracked files
under `web/` without tests or notes, a `_redirects` rule that serves `index.html` at
`/`, and `CATALOG_URL` (when set) written into the copy's `config.mjs`. It appends a
hash of the shipped files to `sw.js`'s `CACHE_VERSION`, so any change, a new catalog
URL included, is a new service worker: the next load installs it, re-caches the app,
reloads once and shows "Updated to the latest version." Cloudflare's
HTML handling is off in `wrangler.jsonc`: its default redirects `/index.html` to `/`,
and the installed app starts at `./index.html`, so offline launches would fail.

The `release` environment needs:

| Name | Kind | Used by |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | deploy (an account token with *Edit Cloudflare Workers*) |
| `CLOUDFLARE_ACCOUNT_ID` | secret | deploy |
| `CATALOG_URL` | variable | deploy (`https://<app address>/catalog.json`; blank deploys with no catalog) |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | secrets | docsets |
| `R2_BUCKET` | variable | docsets (the docs bucket's name; must match `bucket_name` in `wrangler.jsonc`) |
| `R2_ARCHIVE_BUCKET` | variable, optional | docsets (the private archive bucket's name) |

## Foundations (what the spike proved, now the base)

1. **The `.dsidx` is usable as-is** — no schema change, no re-indexing.
2. **Only `zealScore` is custom** — [`fuzzy.mjs`](./fuzzy.mjs) implements the
   **fzy** matcher (MIT); the standard search query then runs unchanged.
3. **The implementation is faithful to fzy** — [`fuzzy.test.mjs`](./fuzzy.test.mjs)
   replays 72 assertions covering fzy's documented properties, including the
   camelCase/backtracking regressions.
4. **It runs on the real WASM engine** — `validate-wasm.mjs` produces
   *byte-identical* scores to native `node:sqlite` on `@sqlite.org/sqlite-wasm`.

## Performance note (one honest caveat)

`zealScore` runs once per row over a full scan — native Zeal does the same, but in
the browser each call crosses the JS↔WASM boundary (~3–4× the native cost). A
result-preserving `LIKE`-subsequence pre-filter (`web/search.mjs`) cuts that 5–7×
on typical queries; the short-query worst case can be closed by compiling
`zealScore` into a custom sqlite-wasm build (documented, not yet shipped — see
[web/PERF.md](./web/PERF.md)). Details in SPEC §5.

## Status

The architecture is built and verified end-to-end (M0–M13; see SPEC §11):
the offline PWA, one-file docdb storage, a versioned catalog with CI-built docs,
local import, first-class failure states, and a first accessibility pass. The
remaining work to a finished product — pointing the app at the real R2 bucket,
verifying the first CI scrape, real-AT verification — is tracked in
**[ROADMAP.md](./ROADMAP.md)**.

## License

MIT — see [`LICENSE`](./LICENSE). Third-party credits (notably **fzy**, MIT, the
origin of the `zealScore` algorithm) are in
[`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md). Zeal Web reads the Dash
`.docset` format for local import; it contains no code from the Zeal application
(which is vendored under `zeal/` for reference only and is not part of the build).
The docs pipeline runs [DevDocs](https://github.com/freeCodeCamp/devdocs) (MPL-2.0)
as a build-time tool in CI; it is not part of the app.
