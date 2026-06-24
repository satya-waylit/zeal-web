<!-- Copyright (c) 2026 Waylit -->
<!-- SPDX-License-Identifier: MIT -->

# Zeal Web — Roadmap

The path from "the architecture is proven" to "a stranger installs it and uses it
for a week." The architecture is done (search core, UI, registry, offline PWA,
acquisition, lifecycle, Electron scaffold — see [SPEC.md](./SPEC.md) §11 for the
M0–M7 build log). What remains is **product**, not architecture: real-world
breadth, the quality engineering around the code, and the decisions a spec focused
on de-risking deliberately skipped.

Tiers are by *gate*, not size. **P0** = it isn't a product until these are true.
**P1** = table stakes a real product has. **P2** = scale and polish.

Status: ✅ done · 🟡 in progress · ⬜ not started.

---

## P0 — the gates to calling it a product

### ✅ Acquisition: in-app download + catalog
*Was the headline gap: the app could only import a `.docset` you already had on
disk.* Now there is a feed-download path and an in-app catalog.
- ✅ `web/feeds.mjs` — Dash XML + JSON feed parsing, archive download, **`.tgz`
  extraction in the browser** (gunzip via `DecompressionStream` + a ustar/GNU/pax
  tar parser), feeding the **same** import pipeline as FS-import.
- ✅ CORS handled via a user-configurable proxy (PWA) / direct fetch (Electron),
  stored per-origin and editable in the catalog dialog.
- ✅ Catalog UI: browse `web/catalog.json`, install, add-by-feed-URL, per-docset
  state, storage usage. Starter catalog of real Dash feeds.
- ✅ **Tarix partial-extract** (`web/tarix.mjs`, implements the tarix archive
  format): a `tarix`-flagged feed retains the compressed
  `.tgz` + its index and serves documents on demand (no Documents/ explosion in
  OPFS); verify-or-full-extract fallback. Covered by `web/tarix.test.mjs` (8 unit) +
  `web/tests/tarix.spec.mjs` (2 e2e).
- ✅ Tests: `web/feeds.test.mjs` (37 unit, incl. a real tar.gz round-trip through
  `collectFromFiles` + tarix index helpers) + `web/tests/catalog.spec.mjs` (3 e2e,
  network stubbed).

### ✅ Docset lifecycle: update + remove
*Was install-only — a leak, not a lifecycle.*
- ✅ `opfs.removeDocset` / `opfs.removePath` — delete the id-keyed OPFS subtree +
  rewrite the manifest. `registry.removeDocset` — drop from the live set, purge
  path keys, close the SQLite connection.
- ✅ Update = re-download from the stored `feed_url`, re-import in place (same id).
- ✅ UI: two-click-confirm Remove + Update in the manage dialog; live, no reload.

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
- ⬜ Breadth sweep: install the rest of the top real docsets (Python, MDN/
  JavaScript, Go, Rust, PostgreSQL, …) and fix the long tail — 50k+ symbols,
  in-page JS that matters, exotic asset layouts. *(Blocked here on network egress
  to the feed/archive hosts; Django was the available specimen.)*
- ⬜ Decide the theme-bridge policy for arbitrary docset CSS (SPEC §14): real
  docsets currently render in their own (light) styling while the chrome themes —
  theme the chrome only vs. per-docset light/dark handling.
- ⬜ Grow the real-docset corpus beyond Django as a committed/CI fixture.

---

## P1 — table stakes

### ⬜ CI
- ⬜ GitHub Actions: run `test:unit` + `test:e2e` (Playwright) on every push/PR.
- ⬜ Cache the Playwright browser; gate merges on green.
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
    persistent, dismissible **Limited-mode banner** (the app still runs read-only
    against the built-in docsets via the dev-server fallback), with the reason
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
  - 🟡 `tarix.mjs` — **removed**. The tarix format's reference tool
    ([fastcat/tarix](https://github.com/fastcat/tarix)) is **GPL-2.0**, so rather than
    rely on a "reimplemented from the format" argument the encumbered reader was
    deleted; a clean reimplementation (same `TarixArchive` / `openTarixIndex` /
    `fileRange` API) is planned. The unencumbered plumbing (app.js read/install,
    `opfs.importDocsetTarix`, `feeds.deriveTarixIndexUrl` / `extractTarixIndex`) and
    the engine tests/fixture are left in place, importing `./tarix.mjs`, so the new
    file slots straight in.
- **Bucket B — mirrors a data format, recited to the spec:**
  - ✅ `feeds.mjs` + `electron/feeds.js` (Dash feed XML/JSON) and `search.mjs` —
    comments/citations now reference the *format specs* + fzy, not `*.cpp:NNN`.
- **Bucket C — original code, headers swapped:**
  - ✅ `opfs.mjs`, `docpack.mjs`, `failures.mjs`, `import.mjs`, `sw.js`, `app.js`,
    `content.js`, `styles.css`, `index.html`, all tests, build/Electron scripts —
    GPL header → MIT header asserting **Waylit** copyright (53 files swapped); the
    `electron/package.json` `license` field is now `MIT` and root `package.json`
    declares `"license": "MIT"`.
- **Finish:**
  - ✅ Top-level **MIT `LICENSE`** + **`THIRD-PARTY-NOTICES.md`** crediting fzy (MIT),
    SQLite (public domain), `tar` (ISC), and noting Dash/`.docset` / feed / tarix
    format interop. (No web fonts are shipped — platform-native stacks.)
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
  story (File System Access is Chromium-only; the webkitdirectory + zip + feed
  paths cover the rest).
- 🟡 **Electron completion** — ✅ the M7 scaffold now runs end-to-end (boots the
  web core under `app://` with SW + OPFS live; opt-in `_electron` smoke test);
  ✅ the native CORS-free feed download is wired into the catalog UI (no proxy) via
  a `window.zealNative.fetchUrl` → main `net.fetch` bridge feeding the shared OPFS
  install pipeline; ✅ fixed two scaffold bugs found by first run (`allowServiceWorkers`
  privilege, `/docsets` seed-mount shadow); ✅ tarix partial-extract (now in the web
  core, so it applies in Electron too — see Acquisition). ⬜ remaining: app icon,
  packaging/signing/auto-update, and an optional serve-downloaded-docsets-from-disk
  path (the `/zeal-download/` mount is reserved for it).
- ⬜ **Feed catalog at scale** — pull the full Dash feed index rather than the
  hand-curated `catalog.json`; search/filter within the catalog.
- ⬜ **Distribution & ops** — hosting/deploy story, PWA self-update messaging,
  optional error monitoring.
- ⬜ **End-user docs** — install, supported browsers, adding docsets,
  troubleshooting (distinct from the developer-facing README/SPEC).

---

## Sequencing

The critical path is cleared (P0 acquisition + lifecycle), and real-docset breadth
is proven against a real docset (the machinery is built; the multi-docset sweep is
network-blocked here). Recommended next order:

1. **Real-docset breadth — finish the sweep** when feed/archive egress is available
   (or by hand-dropping more docset zips): run the top docsets through and fix the
   long tail (50k+ symbols, exotic layouts).
2. **CI** — lock in everything above so it can't regress *(needs a repo first)*.
3. **Failure UX (done, first cut) + a11y (done, first cut)** — the difference
   between "demo" and "product". Failure UX has first-class degraded/fatal/quota/
   corrupt states (`failures.mjs`); accessibility now has combobox/listbox search,
   toggle-button facets, labelled landmarks, a modal focus trap, and an AA contrast
   audit (`a11y.spec.mjs` + `a11y-contrast.test.mjs`). What remains in both: real-AT
   verification, and mid-session quota/SW-update recovery prompts.
4. **Relicense to MIT** — the code work is **done** (fzy-sourced `fuzzy.mjs`,
   schema-reconstructed query/view, MIT headers + `LICENSE`/`THIRD-PARTY-NOTICES.md`);
   the GPL-2.0-derived `tarix.mjs` was **removed** pending a clean reimplementation.
   Remaining: **lawyer sign-off** before any public ship, then branding.
5. P2 as scale and the Electron audience demand.
