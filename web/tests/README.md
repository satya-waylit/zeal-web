# Integration test-suite (`web/tests/`)

End-to-end tests that drive the **real app in a real browser**. Where
[`fuzzy.test.mjs`](../../fuzzy.test.mjs) and [`docpack.test.mjs`](../docpack.test.mjs)
prove the search core in isolation under `node`, this suite proves the whole
pipeline through Chromium: OPFS seeding, the `zealScore` query over `sqlite-wasm`,
the Service-Worker reader, facet filters, keyboard nav, theme persistence, and
FS-import of a docset.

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

`pretest:e2e` regenerates the import fixture, so `pnpm test:e2e` is self-contained.
To rebuild the fixture by hand: `pnpm test:fixtures`.

## Layout

| File | Role |
|------|------|
| `../../playwright.config.mjs` | Config: boots `server.mjs`, points Playwright at the local Chromium. |
| `server.mjs` | Zero-dep static server (the test-time stand-in for the Caddyfile — sets the `.wasm` mime + `no-cache`). |
| `helpers.mjs` | `bootApp` / `search` / `results` shared across specs. |
| `fixtures/make-fixture-docset.mjs` | Builds `Fixture.docset.zip`, a real Dash docset for the import spec. |
| `boot.spec.mjs` | SW registration, OPFS seed, registry build, reload. |
| `search.spec.mjs` | `zealScore` over `sqlite-wasm`, ranking, fuzzy highlight, empty state. |
| `keyboard.spec.mjs` | `/` `↑` `↓` `↵` `Esc` navigation. |
| `facets.spec.mjs` | Docset + type rail filters. |
| `reader-theme.spec.mjs` | Sandboxed srcdoc reader + theme persistence. |
| `import.spec.mjs` | FS-import → docpack → OPFS → live search → packed reader. |
| `catalog.spec.mjs` | Feed download + lifecycle (install-from-URL, remove) — feed/archive stubbed via `page.route`. |
| `tarix.spec.mjs` | Tarix partial-extract end to end: a `tarix` feed installs the compressed archive + index, search works off the extracted `.dsidx`, and a page renders served **on demand from the archive** (with a proof that Documents are not extracted to OPFS). Fixture built by `fixtures/make-tarix-fixture.mjs`; network stubbed via `page.route`. |
| `real-docset.spec.mjs` | A **real** third-party docset (Django): WAL `.dsidx`, pre-existing ZDash view, read-time asset inlining, injected bridge, cross-link nav. Skips if the fixture is absent. |
| `failure-ux.spec.mjs` | Graceful degradation: with the Service Worker removed, the limited-mode banner shows, read-only search still works, imports are refused clearly, and the banner dismisses. |
| `a11y.spec.mjs` | Accessibility semantics: search combobox + result listbox (`aria-activedescendant`), rail facets as keyboard toggle buttons, labelled landmarks, catalog dialog focus trap + return-focus. (Static contrast audit is `web/a11y-contrast.test.mjs`, run under `node`.) |
| `electron-smoke.spec.mjs` | **Opt-in.** Launches the real Electron shell (`_electron`) and asserts it boots the web core under `app://` (SW + OPFS live) and installs a feed with no CORS proxy via the native bridge (loopback server). Skips unless `ELECTRON_SMOKE=1` and the Electron binary is present; needs a display (`xvfb-run`). See [`electron/README.md`](../../electron/README.md). |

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
  start empty and the seed path is exercised every run.
