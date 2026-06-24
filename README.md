# Zeal Web

A local-first, installable **web app** for browsing Dash/Zeal docsets. It loads
**unmodified Dash `.dsidx` indexes**, runs the standard docset search query, and
ranks results with **`zealScore`** — a SQLite UDF implementing the **fzy** fuzzy
matcher (MIT) — entirely in JavaScript + WASM, with no native code. Docsets are
stored offline (OPFS) and served by a Service Worker, so search and reading need
no network.

It began as a spike answering the question that looked hardest — *can Zeal's search
core run as a pure web app?* It can, bit-for-bit (see [Foundations](#foundations)).
That's no longer the question; this is now a working app, built out across storage,
offline shell, acquisition, and lifecycle. What's left to call it a finished
product is tracked in **[ROADMAP.md](./ROADMAP.md)**.

> **[SPEC.md](./SPEC.md)** is the plan of record — architecture, data model,
> design system, the offline shell, the build log (M0–M7), and open risks.
> **[ROADMAP.md](./ROADMAP.md)** is the path from here to product. This README is
> the quick tour.

## What it does

- **Runs real docsets unmodified** — the same `searchIndex` table, the same
  `CREATE INDEX … COLLATE NOCASE`, the same `WHERE score > 0` alias trick, on
  `sqlite-wasm`. Both schema shapes: **Dash** (`searchIndex` table) and **ZDash**
  (Apple Core Data — a compatibility `CREATE VIEW` over the Core Data tables).
- **Fuzzy ranking via fzy** — `zealScore` implements the fzy matcher in JS and is
  registered as a SQL UDF, so the standard search query runs unchanged. The live
  result highlight is driven by the real match positions.
- **Three-pane, keyboard-driven UI** — rail (docsets + type facets), results
  (fuzzy-highlighted, with Dash-style type sigils), reader (the docset's real HTML
  in a sandboxed frame). Light/dark theme that respects the OS. Platform-native
  fonts — the OS mono font for code identifiers, the OS UI font for prose.
- **Installable, fully offline PWA** — docset bundles persist in OPFS; a Service
  Worker serves them (Zeal's local HTTP server analogue) and precaches the app
  shell. No CDN, no web fonts; sqlite-wasm is vendored.
- **Get docsets two ways** — **download from a feed** (browse the in-app catalog or
  paste a feed URL; the `.tgz` is fetched, extracted, and installed in the browser)
  or **import from disk** (pick a `.docset` folder, or drop a zipped one). Feeds that
  ship a **tarix** index are kept compressed and served on demand — no full unpack.
- **Manage docsets** — update (re-download from the feed) and remove, live, with
  storage usage shown. Installed via either path, they share one on-disk layout.
- **Electron wrapper** — the same web core in a desktop shell that adds CORS-free
  feed download (the in-app catalog installs feeds with no proxy, routed through
  the native bridge into the shared OPFS pipeline), a tray, and an optional hotkey.
  Boots under `app://` with the SW + OPFS backend live; verified headlessly by an
  opt-in Playwright `_electron` smoke test (see `electron/`).

## Architecture at a glance

```
UI (three-pane)            app.js · content.js · styles.css
  reader = sandboxed iframe over the docset's real HTML (theme/nav bridge)
Search core                fuzzy.mjs (zealScore) + sqlite-wasm, per-docset, merged
Registry                   registry.mjs — Dash/ZDash, the resolveUrl storage seam
Storage / serving          opfs.mjs (persist) + sw.js (serve from OPFS)
Acquisition                feeds.mjs (feed → .tgz → extract) · import.mjs (FS/zip)
                           → both feed into one install pipeline (docpack → OPFS)
```

The seam that makes the shells interchangeable: Zeal serves docset pages over a
local HTTP server; that maps 1:1 onto a Service Worker serving from OPFS (PWA) or
an `app://` origin (Electron), reached through the registry's single `resolveUrl`.

## Run it

```sh
# 1. Unit tests (no browser): the fuzzy port, the docpack store, the feed path.
node fuzzy.test.mjs           # 72/72 zealScore parity vs the fzy reference
node web/docpack.test.mjs     # the per-docset SQLite blob store
node web/feeds.test.mjs       # feed parsing + .tgz extract + tarix index → import pipeline
node --test web/tarix.test.mjs   # tarix partial-extract engine (random-access reads, verify)
node web/failures.test.mjs    # failure-state classification (degraded/fatal/quota)
node web/a11y-contrast.test.mjs  # WCAG AA contrast of the design tokens (both themes)

# 2. Build the shipped docset bundles + the manifest.
#    Required on a fresh clone — web/docsets/ is regenerable and not committed.
node make-bundles.mjs         # Bash, Lua (Dash) + Redis (ZDash) → web/docsets/

# 3. Serve web/ over http and open it (localhost is a secure context → SW + OPFS).
cd web && python3 -m http.server 8080      # or: caddy run (see Caddyfile, faster)
# open http://localhost:8080
#   first load seeds OPFS from the bundles; reloads run fully offline.
#   add docsets: rail "⤓" (catalog / feed download) or "+" (import a folder/zip).

# 4. End-to-end tests (Playwright).
node web/tests/fixtures/make-fixture-docset.mjs   # build the import + feed fixtures
./node_modules/.bin/playwright test               # 36 specs across the app
#   (real-docset.spec.mjs skips unless a real Django.docset.zip is present —
#    drop one at the repo root or web/tests/fixtures/ to run it.)

# 5. Electron shell (needs `npm install` + a display; GTK/X11 libs on headless).
cd electron && npm install && npm start
#   headless: xvfb-run -a npm start
#   opt-in smoke test (boot + native feed download, no proxy):
#   ELECTRON_SMOKE=1 xvfb-run -a ./node_modules/.bin/playwright test electron-smoke
```

> The PWA can't fetch docset feeds directly (their hosts aren't CORS-enabled), so
> feed download needs a CORS proxy configured in the catalog dialog's *Download
> settings*; the Electron shell fetches them directly. Importing from disk needs
> no network at all.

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

The architecture is built and verified end-to-end (M0–M11; see SPEC §11), now
including a real third-party docset (the Django docs), first-class failure states
(degraded/limited mode, fatal screens, quota + corrupt-index handling), and a
first accessibility pass (combobox/listbox search, toggle-button facets, labelled
landmarks, a modal focus trap, and a WCAG AA contrast audit). The Electron shell
now boots the web core end-to-end (`app://` + SW + OPFS) with the native CORS-free
feed download wired into the renderer. The remaining work to a finished product —
the multi-docset breadth sweep, CI, real-AT verification — is tracked
in **[ROADMAP.md](./ROADMAP.md)**.

## License

MIT — see [`LICENSE`](./LICENSE). Third-party credits (notably **fzy**, MIT, the
origin of the `zealScore` algorithm) are in
[`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md). Zeal Web reads the Dash
`.docset`, docset-feed, and tarix formats for interoperability; it contains no
code from the Zeal application (which is vendored under `zeal/` for reference
only and is not part of the build).
