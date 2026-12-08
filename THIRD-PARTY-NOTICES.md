# Third-party notices

This project (Zeal Web) is licensed under the MIT License (see `LICENSE`). It
includes, vendors, or depends on the third-party works listed below. Each is the
property of its respective authors and is used under its own license.

## Algorithm

- **fzy** — the fuzzy-matching algorithm implemented by `zealScore` in
  `fuzzy.mjs` (and `web/fuzzy.mjs`) is a JavaScript implementation of fzy's
  scoring algorithm and constants.
  - Copyright (c) 2014 John Hawthorn
  - License: MIT
  - https://github.com/jhawthorn/fzy

## Vendored assets (`web/vendor/`)

- **SQLite / `@sqlite.org/sqlite-wasm`** (`web/vendor/sqlite3.mjs`,
  `web/vendor/sqlite3.wasm`) — the WebAssembly build of SQLite used to run docset
  indexes in the browser.
  - SQLite is in the public domain. https://sqlite.org/copyright.html

The app ships **no web fonts** — text renders in the reader's platform-native
font stacks (`--font-sans` / `--font-mono` in `web/styles.css`).

## Build-time tool (not shipped)

- **DevDocs** (https://github.com/freeCodeCamp/devdocs) — its scrapers are run in CI
  by the docs pipeline (`pipeline/`) to turn upstream documentation into the docs we
  publish. DevDocs is a tool: none of its code is included in or shipped with the
  app, and our overlay scrapers (`pipeline/overlay/`) are new files written against
  its public scraper API.
  - Copyright (c) Thibaut Courouble and other contributors (freeCodeCamp/devdocs)
  - License: MPL-2.0
- **Documentation content.** Each published doc file carries its own upstream
  attribution and license, taken from the attribution block DevDocs places on its
  pages. The text of each doc belongs to its authors and is distributed under its own
  license; check the attribution inside a doc before redistributing it.

## Runtime / build dependencies

- **`@sqlite.org/sqlite-wasm`** — see above.
- **`@aws-sdk/client-s3`** (pipeline only, CI upload to R2) — Apache-2.0; not part of
  the app.
- **`@playwright/test`** — development and end-to-end testing only; not
  redistributed as part of the app.

## Format interoperability (no third-party code)

Zeal Web reads the **Dash / Zeal `.docset` bundle format** (including the Apple Core
Data "ZDash" index variant) for local import. This is a data-format interoperability
target: the project implements a reader for that format from its on-disk structure.
No code from Dash or from the Zeal application (https://github.com/zealdocs/zeal) is
included in or derived into this project.
