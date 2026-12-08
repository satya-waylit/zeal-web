<!-- Copyright (c) 2026 Waylit -->
<!-- SPDX-License-Identifier: MIT -->

# Zeal Web — Roadmap

The path from "the architecture is proven" to "a stranger installs it and uses it
for a week." The architecture is done (search core, UI, registry, offline PWA,
acquisition, lifecycle, the DevDocs build pipeline and versioned catalog — see
[SPEC.md](./SPEC.md) §11 for the M0–M13 build log). What remains is **product**, not architecture: real-world
breadth, the quality engineering around the code, and the decisions a spec focused
on de-risking deliberately skipped.

Tiers are by *gate*, not size. **P0** = it isn't a product until these are true.
**P1** = table stakes a real product has. **P2** = scale and polish.

Status: ✅ done · 🟡 in progress · ⬜ not started.

---

## P0 — the gates to calling it a product

### ✅ Acquisition: versioned catalog + local import
*Was the headline gap: the app could only import a `.docset` you already had on
disk.* The third-party feed download path that first closed it (and the desktop
shell built around it) was replaced in M13 (SPEC §9, §11).
- ✅ **Pipeline** (`pipeline/`): DevDocs scrapers (plus our overlay scrapers) run in
  CI weekly, repack each doc version into one SQLite docdb, and publish docs +
  `catalog.json` to Cloudflare R2. Version rules keep the newest 3 plus versions
  still supported.
- ✅ **Catalog UI**: one row per doc, a chip per version, update-available state,
  visible sizes, a storage check before download, an "Installed" section.
- ✅ **Local import** of a `.docset` folder or `.zip` (Dash and ZDash) converted to
  the same docdb.
- ✅ Search over every enabled version; `<name> <version>` labels and a version
  badge. The app starts empty; a one-time notice covers cleared legacy installs.
- ✅ Tests: `docdb`, `catalog`, `docset-convert` and `pipeline/test/*` unit suites;
  `catalog.spec`, `legacy.spec`, `import.spec` e2e.
- ⬜ Not live yet: see **Next steps** below (R2 bucket, catalog URL, first scrape).

### ✅ Docset lifecycle: enable, update, remove
- ✅ Enable/disable a version from its chip; update is opt-in ("update available"
  keeps the installed copy working until the user updates); remove deletes the
  version's OPFS file and closes its connection. Live, no reload.

### 🟡 Real-docset breadth
*The whole app had only ever run against bundles we generate ourselves.* It now
ingests a real third-party docset (Django) end-to-end, which surfaced and fixed
the gaps the generated bundles hid. What remains is the breadth sweep across many
docsets.
- ✅ Proven against the real **Django** docs (a Sphinx site, 5,621 symbols):
  imports, searches, renders, and navigates. Covered by `real-docset.spec.mjs`.
- ✅ Fixed what broke vs. our own bundles:
  - **Relative assets** — the reader now inlines *all* same-bundle subresources at
    read time (every `<link>` stylesheet + nested `@import`, `url()` images/fonts
    → data URIs, `<img>` → data URIs), generalizing what `make-bundles` does at
    build time. A null-origin srcdoc frame can fetch nothing, so this is required
    for any docset we didn't author. (`assembleDoc` in `web/app.js`.)
  - **External scripts** neutralized (they can't load null-origin and only error).
  - **Missing nav bridge** — real pages don't carry our baked-in BOOTSTRAP, so the
    reader injects a generic bridge that resolves plain relative cross-links (no
    `data-path`) and scrolls to apple_ref fragment anchors.
  - Confirmed the existing **WAL-mode `.dsidx`** normalization and **ZDash**
    detection (a pre-existing `searchIndex` *view*) already handled this docset.
- 🟡 Breadth sweep: the recipes cover htmx, django-crispy-forms, celery, click,
  python, django, javascript, bash, lua, redis, go, rust and postgresql. What
  remains is running them through the first real CI scrape and fixing the long tail
  — 50k+ symbols, in-page JS that matters, exotic asset layouts.
- ⬜ Decide the theme-bridge policy for arbitrary docset CSS (SPEC §14): real
  docsets currently render in their own (light) styling while the chrome themes —
  theme the chrome only vs. per-docset light/dark handling.
- ⬜ Grow the real-docset corpus beyond Django as a committed/CI fixture.

---

## P1 — table stakes

### 🟡 CI
- ✅ `.github/workflows/ci.yml` runs `test:unit`, the site build and `test:e2e`
  (Playwright) on PRs; `deploy.yml` runs it on each push to main, then deploys the app
  to Cloudflare Workers from the `release` environment; `docsets.yml` runs the weekly
  scrape + R2 upload from the same environment.
- ⬜ Cache the Playwright browser; gate merges on green (branch protection).
- ✅ Hardened the one timing-flaky e2e (`reader-theme` "re-themes live" raced the
  async `srcdoc` set — now polls for a settled srcdoc before toggling).

### 🟡 Failure UX (graceful degradation)
*Was: boot-time failures went to `console.error` and degraded mode was silent.*
- ✅ One pure, unit-tested classifier (`web/failures.mjs` + `failures.test.mjs`,
  36 assertions) owns the wording/branches; the UI only renders what it returns.
- ✅ First-class states wired in:
  - **Unsupported browser** (no WebAssembly) → a full-pane fatal screen naming
    real browsers, instead of a crash inside `sqlite3InitModule`.
  - **OPFS unavailable / insecure context / SW registration failure** → a
    persistent, dismissible **Limited-mode banner** (the app still runs, empty and
    read-only, via the dev-server fallback), with the reason
    distinguished (no-SW-API vs. failed-to-start vs. private storage vs. insecure
    origin). Covered by `failure-ux.spec.mjs` (3 e2e, SW removed via init script).
  - **Quota exceeded** mid-import / mid-install → an "Out of storage — remove a
    docset to free space" toast, not a raw DOMException.
  - **Corrupt `.dsidx` / not-a-docset at boot** → the per-docset skip
    (`createRegistry` already isolates) is now **surfaced** as an error banner
    naming the affected docset, not a silent `console.error`.
  - A fatal boot error is classified (no-WASM / out-of-storage / generic) into a
    titled screen with an actionable hint.
- ⬜ Mid-session quota/OPFS-loss recovery UI (re-try, free-space affordance beyond
  the toast); first-class **SW update available → reload** prompt.

### 🟡 Accessibility
*Was: clickable `<li>`s, a result list with `role="option"` but no owning listbox,
silent degraded contrast, and a modal that let focus escape behind it.*
- ✅ Semantics wired in (covered by `web/tests/a11y.spec.mjs`, 5 e2e):
  - **Search = combobox / results = listbox** — `#q` is `role="combobox"`
    (`aria-controls`, `aria-expanded`, `aria-autocomplete="list"`); `#results` is
    `role="listbox"`; the active option is tracked with `aria-activedescendant`
    while focus stays in the input (↑/↓ move it, no DOM-focus thrash).
  - **Rail facets are real toggle `<button>`s** with `aria-pressed` — keyboard-
    operable (Enter/Space) for free, instead of mouse-only `<li>`s.
  - **Landmarks labelled** — `nav` (rail), `section.results`, `section.content`
    (reader); decorative sigils/dots are `aria-hidden`; `#dbstat`/`#meta` are
    polite live regions.
  - **Modal focus trap + return-focus** — opening the catalog moves focus in,
    Tab/Shift+Tab cycle within the card (collapsed-`<details>` content correctly
    excluded), and Escape/close returns focus to the trigger. The add-docset
    menu button reflects `aria-haspopup`/`aria-expanded`.
- ✅ **Contrast pass, both themes** — a pure audit (`web/a11y-contrast.test.mjs`,
  52 checks) parses the design tokens out of `styles.css` and asserts WCAG AA
  (4.5:1 text, 3:1 large/UI) on every surface; `--ink-3` was darkened (light) /
  lightened (dark) to clear it. Guards against a future token dimming text below AA.
- ⬜ Verify the end-to-end keyboard model with a **real screen reader** (NVDA/
  VoiceOver) — the e2e proves the ARIA wiring, not the lived AT experience.

### 🟡 Relicense to MIT (sever the GPL dependency)
*The tree began as a GPL-3.0 derivative of Zeal. The code work to ship under
**MIT** — re-sourcing or rewriting everything that derived from Zeal, then
relicensing the original code — is **done**; what remains is legal sign-off.
**Not legal advice — get a lawyer to sign off before any public, MIT-licensed
release.*** The work, by bucket:

- **Bucket A — was Zeal-GPL-derived, re-sourced:**
  - ✅ `fuzzy.mjs` (+ root `fuzzy.mjs`) (`zealScore`) — re-sourced from **fzy**
    (John Hawthorn, **MIT**): header → MIT + Waylit copyright + fzy credit; comments
    cite fzy's `match.c`/`match.h`, not Zeal's `fuzzy.cpp`. 72/72 parity preserved.
  - ✅ `registry.mjs` `FUZZY_SQL` + the ZDash `CREATE VIEW` — documented as
    reconstructed from the `searchIndex` / Apple Core-Data schema; all `docset.cpp`
    citations dropped.
  - ✅ The one GPL-2.0-adjacent reader (for the old archive format) was removed in
    M13 with the feed path, so that question no longer applies.
- **Bucket B — mirrors a data format, recited to the spec:**
  - ✅ `docset-convert.mjs` (Dash/ZDash import) and `search.mjs` — comments/citations
    reference the *format specs* + fzy, not `*.cpp:NNN`.
- **Bucket C — original code, headers swapped:**
  - ✅ `opfs.mjs`, `failures.mjs`, `import.mjs`, `sw.js`, `app.js`, `content.js`,
    `styles.css`, `index.html`, all tests, build scripts — GPL header → MIT header
    asserting **Waylit** copyright; root `package.json` declares `"license": "MIT"`.
- **Finish:**
  - ✅ Top-level **MIT `LICENSE`** + **`THIRD-PARTY-NOTICES.md`** crediting fzy (MIT),
    SQLite (public domain), and noting DevDocs (MPL-2.0) as a build-time tool and
    Dash `.docset` format interop. (No web fonts are shipped — platform-native stacks.)
  - ✅ Flipped the CLAUDE.md convention to the MIT header + "don't copy from `zeal/`";
    dropped the load-bearing `*.cpp:NNN` citations from code comments (now format/spec
    references). README reframed (fzy, not "ported from Zeal").
  - ⬜ **Lawyer review** of the result before any public MIT release (the one
    remaining gate).

### ⬜ Branding
- ⬜ Settle the relationship to upstream Zeal (separate product / clean reimpl) and
  the product name + icon/trademark before shipping under "Zeal".

---

## P2 — scale & polish

- ⬜ **Perf at real scale** — measure the ≤2-char worst case and 50k+ symbols on
  real docsets; decide whether to ship the native-`zealScore` build
  ([web/PERF.md](./web/PERF.md)).
- ⬜ **OPFS under storage pressure** — eviction behavior on a large library;
  per-docset size accounting in the manage UI.
- ⬜ **Browser support matrix** — declare + test the Chromium / Firefox / Safari
  story (File System Access is Chromium-only; the webkitdirectory + zip paths cover
  the rest; the catalog path needs only `fetch`, OPFS and a Service Worker).
- 🟡 **Distribution & ops** — hosting/deploy done (Cloudflare Workers, `deploy.yml`);
  each deploy that changes the app is a new service worker, applied on the next load
  with an "Updated" toast. Left: checking for updates in a tab that stays open for
  days (today the check runs at page load), optional error monitoring.
- 🟡 **End-user docs** — `docs/USER_GUIDE.md` covers the catalog and local import;
  still to add: a supported-browsers table that matches the test matrix.

---

## Next steps (docs pipeline follow-ups)

1. ⬜ **Create the R2 buckets and set the catalog URL** — a private bucket for
   `catalog.json` + `docs/` (read through the app's Worker, `worker/index.mjs`), an
   optional private bucket for archives, and the `release` environment's secrets and
   variables, `CATALOG_URL` included (README, "CI and deployment"). Until then the app
   deploys with no catalog and only local import works, and the scheduled build fails
   naming the missing secrets.
2. ⬜ **Verify the first CI scrape** — run `docsets.yml` (manual dispatch, `only` one
   doc first). Check in particular that the **`crispy_forms` overlay scraper** works
   against the live site (it has not been run there), and **whether DevDocs ships a
   `celery` scraper** (if not, Celery needs an overlay). Decide whether to pin the
   DevDocs checkout instead of tracking `main`.
3. ⬜ **Backfill supported versions later, if wanted** — the pipeline starts from
   the latest and keeps the newest three plus anything still supported; older
   supported releases (e.g. earlier Django LTS) can be added by hand when needed.
4. ⬜ **A custom domain** for the app, if wanted. The docs are served through the app's
   Worker (no r2.dev), so only `CATALOG_URL` changes; a zone also enables CDN caching of
   the Worker's responses (the Cache API is unavailable on workers.dev).
5. ⬜ **Set verified `prepare` steps for python, bash, redis; verify go in CI** —
   go now has a `prepare` that starts a local `godoc` on :6060 for DevDocs' Go
   scraper (checked locally, unverified until the first CI run). python, bash and
   redis most likely use a `FileScraper` reading `docs/<slug>` in the checkout, so
   they fail until a recipe `prepare` command fetches those sources. Check each
   scraper in DevDocs' `lib/docs/scrapers/` and set `prepare` in
   `pipeline/docs.json` (`pipeline/README.md`, "Recipes that need local sources").

## Sequencing

The critical path is cleared (P0 acquisition + lifecycle), and real-docset breadth
is proven against a real docset (the machinery is built; the multi-docset sweep is
network-blocked here). Recommended next order:

1. **Docs pipeline go-live** — the **Next steps** above: bucket, catalog URL, first
   verified scrape. Then finish the real-docset breadth sweep against real output.
2. **CI** — in place (`ci.yml`, `deploy.yml`); add branch protection so it gates merges.
3. **Failure UX (done, first cut) + a11y (done, first cut)** — the difference
   between "demo" and "product". Failure UX has first-class degraded/fatal/quota/
   corrupt states (`failures.mjs`); accessibility now has combobox/listbox search,
   toggle-button facets, labelled landmarks, a modal focus trap, and an AA contrast
   audit (`a11y.spec.mjs` + `a11y-contrast.test.mjs`). What remains in both: real-AT
   verification, and mid-session quota/SW-update recovery prompts.
4. **Relicense to MIT** — the code work is **done** (fzy-sourced `fuzzy.mjs`,
   schema-reconstructed query/view, MIT headers + `LICENSE`/`THIRD-PARTY-NOTICES.md`);
   the old GPL-2.0-adjacent archive reader is gone with the feed path.
   Remaining: **lawyer sign-off** before any public ship, then branding.
5. P2 as scale demands.
