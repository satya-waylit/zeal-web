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

## Runtime / build dependencies

- **`@sqlite.org/sqlite-wasm`** — see above.
- **`tar`** (Electron shell) — archive extraction in the desktop main process.
  - License: ISC
- **`@playwright/test`** / **Electron** — development and end-to-end testing only;
  not redistributed as part of the app.

## Format interoperability (no third-party code)

Zeal Web reads the **Dash / Zeal `.docset` bundle format**, the **Dash docset
feed format** (XML/JSON), and the **tarix** partial-extract archive format. These
are data-format interoperability targets: this project implements readers for
those formats from their on-disk/on-wire structure. No code from Dash, from the
Zeal application (https://github.com/zealdocs/zeal), or from the tarix tool
(https://github.com/fastcat/tarix, GPL-2.0) is included in or derived into this
project.
