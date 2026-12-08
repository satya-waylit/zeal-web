// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// App configuration.

// Where the docs catalog lives. Empty in the source: the deploy writes the release
// environment's CATALOG_URL here (deploy/build-site.mjs), the app's own
// https://<app address>/catalog.json, served by worker/index.mjs. Empty means
// no catalog: the add-docs dialog says none is set up (no Retry) and local import
// still works. localStorage['zeal-catalog-url'] overrides it (tests, staging).
export const DEFAULT_CATALOG_URL = '';

// The catalog URL to use: the localStorage override, else the default.
export function catalogUrl() {
    let override = '';
    try { override = globalThis.localStorage?.getItem('zeal-catalog-url') || ''; } catch { /* no storage */ }
    return override || DEFAULT_CATALOG_URL;
}
