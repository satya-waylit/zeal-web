# Self-built docsets: DevDocs-scraper pipeline, single-file format, versioned catalog

**Problem.** zeal-web's catalog depends on Kapeli feeds. The browser can't fetch those without a
CORS proxy, and the feed site the owner used before (zealusercontributions) is abandoned; it only
wrapped prebuilt archives anyway. We want to build the docs we need ourselves, in several versions,
in a format made for this app, with no proxy and no desktop shell.

**How it works.** A build pipeline in this repo runs DevDocs' open-source scrapers
(`freeCodeCamp/devdocs`, MPL-2.0) in CI. It uses DevDocs' own scrapers for docs DevDocs covers,
plus a small overlay of our own scrapers for docs it lacks. Each scraper writes clean HTML pages and
an index. A shared repack step turns that into **one SQLite file per doc version**, holding the
search index, every page and the metadata. The files and a catalog JSON are uploaded to Cloudflare
R2. The installed web app reads the catalog, downloads the versions the user enables into browser
storage, and searches across them offline. All scraping and conversion happens in CI; the browser
only downloads and opens one file per version. Electron is removed.

**Decisions you're approving**
- DevDocs' scrapers, run by us, are the only engine. Our overlay adds scrapers for missing docs
  (alternatives: `doc2dash` builds from source; DevDocs scrapers plus `doc2dash` for the gaps;
  downloading DevDocs' prebuilt files).
- One SQLite file per doc version is the published and installed format (alternatives: Dash
  `.docset` `.tgz` + feeds; ZIM; plain static files). Zeal/Dash compatibility is not a goal.
- Drop the Kapeli feed path, "add by feed URL", the CORS-proxy setting, and in-browser `.tgz`
  extraction (alternative: keep feeds alongside).
- Drop the Electron shell. This loses the tray icon and the global hotkey (alternative: keep it as
  a second shell).
- A version is the project's own major release, defined per project: Python 3.13, Django 5.2,
  Celery 5.7 (Celery minors count, because they are big), htmx 2. Bug-fix releases fold into it and
  republish it in place.
- Start with the latest version only; no backfilling. New versions are added as they come out and
  the catalog keeps the newest three, plus any older version still inside a published support
  timeline (Django LTS, supported Python releases).
- Updates are never automatic: the catalog shows "update available" and the user chooses.
- Catalog UI: the existing 560px dialog, one row per doc, one chip per version; a chip enables or
  disables that version (alternatives: DevDocs-style flat list; wider two-column grid).
- Search covers every enabled version. Each version is its own sidebar entry and results carry a
  version badge (alternative: one active version per doc).
- Previously installed docsets are not migrated. A one-time notice asks users to re-enable docs
  from the catalog (alternative: migrate the old layout).
- A fresh install starts empty and points at the catalog. Bash/Lua/Redis become test fixtures
  only (alternative: keep seeding them).
- *My call:* the pipeline lives in this repo, and the repack reuses the app's index/pack code via
  Node (alternative: a separate repo or a Python writer, which could drift from what the app reads).
- *My call:* a weekly scheduled GitHub Actions run plus a manual trigger. This is the repo's first
  CI workflow; it also runs the existing tests.
- *My call:* Cloudflare R2 for files, catalog and archive; owner supplies account and credentials as
  repo secrets. The catalog URL is configurable, with ours as the default.
- *My call:* page bodies are stored compressed inside the SQLite file and decompressed on read.
- *My call:* local `.docset`/`.zip` import stays and is converted to the same file. ZDash indexes
  are converted to a plain Dash-style index at import time.

**Open questions:** None.

**What changes for users**
- The catalog lists htmx, django-crispy-forms, Celery, click and today's entries (Python 3,
  JavaScript, Bash, Lua, Redis, Go, Rust, PostgreSQL), each with version chips. Enabling one
  downloads one file; it is searchable right away, offline. No proxy setup.
- Results show their version; the sidebar narrows search to one version.
- A version with a republished build shows "update available"; the installed copy keeps working
  until the user updates.
- After the update, previously installed docsets are gone and a notice explains how to re-enable
  them. Fresh installs open on an empty state pointing at the catalog.
- Desktop (Electron) users lose the app; the installed web app replaces it, without tray or hotkey.
- Errors: a failed download leaves the version disabled with a retry. Before downloading, the
  catalog shows each version's size and warns when storage is too low.

**Touches shared or legacy work**
- **Storage layout, import, Service Worker:** installed docs move from "index file + page pack" to
  one file; local import writes the new format; the SW precache list and page serving change. Page
  URLs still go through the registry's single resolve function.
- **Registry and results UI:** per-version identity, version badges and sidebar entries. The fuzzy
  search query itself stays unchanged.
- **Removed code:** Electron shell and its smoke test, feed parsing, tarix reader, proxy setting,
  first-run seeding, and their tests.
- **Fixture builders:** the Bash/Lua/Redis bundle builder stays, for tests only, and now writes the
  new format.
- **Docs:** user guide, README, SPEC, ROADMAP, CLAUDE.md and third-party notices (DevDocs,
  MPL-2.0, as a build tool; per-doc attribution shipped with each file).

**Risks**
1. DevDocs scrapers read live doc sites; a site redesign or outage breaks that doc's build until
   the scraper is fixed (upstream or in our overlay).
2. Users who had docsets installed lose them at the update and must re-enable them.
3. SQLite files are larger than `.tgz`; per-page compression must keep downloads reasonable.
4. DevDocs is a moving upstream; pinning a commit trades freshness of scraper fixes for stability.
5. Losing Electron removes the tray and global hotkey for anyone who relied on them.

---

## Goals, non-goals, anti-goals
- **Goals:** our own reproducible builds; up to three versions per doc, more while still supported;
  one-file install that works offline; no proxy; adding a doc means adding or enabling a scraper.
- **Non-goals:** Zeal/Dash compatibility; backfilling old versions; per-bug-fix versions;
  automatic updates; a desktop shell.
- **Anti-goals:** a pipeline that needs hand edits for each upstream release; redistributing docs
  whose license forbids it; serving anything from DevDocs' own servers at runtime.

## Constraints
- Owner said: DevDocs quality is the bar and it is used wherever it has coverage; mostly Sphinx,
  occasionally MkDocs for gaps; compatibility doesn't matter; several versions, latest first and
  three kept; updates are opt-in.
- Project: MIT app (DevDocs code is used as a CI tool, not shipped in the app); no code copied
  from GPL `zeal/`; sqlite-wasm in the browser, no native code; no third-party code at runtime.

## Approaches considered
1. **DevDocs scrapers as the only engine** (chosen). Clean, consistent pages; most docs need no
   code; one toolchain and one input format. Cost: a short Ruby scraper per missing doc (DevDocs
   has generic Sphinx and MkDocs scrapers to start from).
2. **DevDocs scrapers + `doc2dash` for gaps.** No per-doc code for Sphinx gaps, but two toolchains,
   two input formats and two kinds of page output.
3. **`doc2dash` builds from source for everything.** Faithful output, but every doc needs a source
   build environment, and pages keep their site's styling and scripts.

## Left to the builder
- The SQLite schema and compression codec, as long as the app's fuzzy query runs over it unchanged.
- How version rules and support timelines are expressed, and how the overlay sits alongside a
  pinned DevDocs checkout.
- Catalog JSON shape, R2 layout, cache headers, version ID format (e.g. `celery@5.7`).
- How DevDocs' HTML and styles render in the reader, including links to other docs.
- What a failed scraper run does: skip that doc and report; never fail the whole run.
