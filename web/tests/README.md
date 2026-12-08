# Integration test-suite (`web/tests/`)

End-to-end tests that drive the **real app in a real browser**. Where
[`fuzzy.test.mjs`](../../fuzzy.test.mjs) and [`docdb.test.mjs`](../docdb.test.mjs)
prove the search core in isolation under `node`, this suite proves the whole
pipeline through Chromium: OPFS storage, the `zealScore` query over `sqlite-wasm`,
the Service-Worker reader, facet filters, keyboard nav, theme persistence, and
local import of a docset and the versioned catalog.

> **Why there was nothing to port.** Upstream Zeal (C++/Qt) ships only unit tests
> (`src/libs/**/tests/*_test.cpp`) — no integration/e2e suite. The one unit test
> worth porting, the fuzzy ranker, already lives in `fuzzy.test.mjs`. This suite
> is therefore *new*, targeting behaviour that only exists in the web version.

## Run

```sh
pnpm install                 # installs @playwright/test
pnpm test:e2e                # builds the fixture, then runs all specs headless
pnpm test:e2e:headed         # watch it drive the browser
pnpm exec playwright test search          # a single spec
pnpm exec playwright test --ui            # interactive runner
```

`pretest:e2e` regenerates the import fixtures, the Bash/Lua/Redis docdb fixtures
(`make-bundles.mjs` → `fixtures/docdb/`) and the catalog fixtures
(`fixtures/make-catalog-fixtures.mjs` → `fixtures/catalog/`, generated from the
pipeline's click DevDocs fixture), so `pnpm test:e2e` is self-contained.
To rebuild them by hand: `pnpm test:fixtures`.

The app ships no docs. Specs that need some call `installFixtures(page)`, which
writes the fixture docdbs straight into OPFS and reloads.

## Layout

| File | Role |
|------|------|
| `../../playwright.config.mjs` | Config: boots `server.mjs`, points Playwright at the local Chromium. |
| `server.mjs` | Zero-dep static server (the test-time stand-in for the Caddyfile — sets the `.wasm` mime + `no-cache`). |
| `helpers.mjs` | `bootApp` / `installFixtures` / `search` / `results` shared across specs. |
| `fixtures/make-fixture-docset.mjs` | Builds `Fixture.docset.zip` (import specs). |
| `fixtures/make-catalog-fixtures.mjs` | Builds the catalog fixtures: click 7/8 docdbs, `catalog.json` and its update / bad-checksum / bad-colour variants. |
| `boot.spec.mjs` | Empty first boot ("No docs yet"), SW registration, registry build over installed docdbs, reload. |
| `legacy.spec.mjs` | Old-layout installs are cleared at boot with a one-time notice. |
| `search.spec.mjs` | `zealScore` over `sqlite-wasm`, ranking, fuzzy highlight, empty state. |
| `keyboard.spec.mjs` | `/` `↑` `↓` `↵` `Esc` navigation. |
| `facets.spec.mjs` | Docset + type rail filters. |
| `reader-theme.spec.mjs` | Sandboxed srcdoc reader + theme persistence. |
| `import.spec.mjs` | FS-import → docdb (one OPFS file) → live search → reader. |
| `reader-missing.spec.mjs` | An entry whose page isn't in the docdb shows "Couldn't load this page". |
| `reader-links.spec.mjs` | An in-page link to `page.html#frag` opens the entry that fragment names. |
| `catalog.spec.mjs` | The catalog dialog: version chips, enable/disable, update-available, wrong-checksum refusal, failed update, storage check, error + Retry, keyboard use, concurrent installs; catalog served from `fixtures/catalog/` via `page.route` and `localStorage['zeal-catalog-url']`. |
| `real-docset.spec.mjs` | A **real** third-party docset (Django) through local import: WAL `.dsidx`, pre-existing ZDash view, read-time asset inlining, injected bridge, cross-link nav. Skips if the fixture is absent. |
| `failure-ux.spec.mjs` | Graceful degradation: with the Service Worker removed, the limited-mode banner shows, the app boots empty, imports are refused clearly, and the banner dismisses. |
| `a11y.spec.mjs` | Accessibility semantics: search combobox + result listbox (`aria-activedescendant`), rail facets as keyboard toggle buttons, labelled landmarks, catalog dialog focus trap + return-focus. (Static contrast audit is `web/a11y-contrast.test.mjs`, run under `node`.) |

## The real-docset fixture

`real-docset.spec.mjs` runs against an actual Django docset rather than one we
generate, because the point is to exercise content we didn't author (Sphinx HTML,
multiple `@import`ed stylesheets, `url()` images, apple_ref anchors, plain
relative cross-links). It is **not** generated and is large (~9 MB), so it isn't
committed; the spec **skips cleanly** when it's missing. To run it, drop a
`Django.docset.zip` (a zipped `.docset` bundle) at either `fixtures/` or the repo
root — the spec checks both.

## Environment notes

- **Chromium only (for now).** OPFS, Service Workers, and `DecompressionStream`
  all work in headless Chromium, which is the spike's primary target. The
  Firefox/Safari `webkitdirectory` import fallback is out of scope here.
- **Browser resolution.** The config auto-discovers a Chromium build under
  `~/.cache/ms-playwright/chromium-*` and launches it with `--no-sandbox`. On a
  normal machine, `pnpm exec playwright install chromium` provides it; override
  with `PW_CHROMIUM_PATH=/path/to/chrome` if needed.
- **Isolation.** Each test gets a fresh browser context, so OPFS + localStorage
  start empty every run.
