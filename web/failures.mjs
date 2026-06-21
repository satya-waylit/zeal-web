// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Failure UX (ROADMAP P1 "graceful degradation"): the single place that turns a
// raw Error / DOMException / capability-probe into a short, human, actionable
// message. The whole point is that boot-time and import-time failures become
// real UI — a fatal screen, a persistent banner, or a friendly toast — instead
// of a `console.error` the user never sees.
//
// Everything here is PURE (no DOM, no globals beyond feature probes), so it is
// unit-tested under node (failures.test.mjs) the way fuzzy/docpack/feeds are.
// app.js owns the rendering (showFatal / addBanner / toast); this owns the words.

// ── Capability probes ─────────────────────────────────────────────────────────

// WebAssembly is non-negotiable: the search core is sqlite compiled to WASM, so
// without it nothing works and we must hard-fail with a clear message rather than
// crash deep inside sqlite3InitModule.
export function supportsWebAssembly() {
    return typeof WebAssembly === 'object'
        && typeof WebAssembly.instantiate === 'function';
}

// ── Error classification ──────────────────────────────────────────────────────

// Is this an out-of-storage failure? Browsers signal a full quota with a
// DOMException named 'QuotaExceededError' (legacy numeric code 22), but it can
// arrive name-only (some OPFS paths), wrapped in another Error, or as a plain
// message — so we match defensively on all three.
export function isQuotaError(e) {
    if (!e) return false;
    if (e.name === 'QuotaExceededError') return true;
    if (e.code === 22) return true;                       // legacy DOMException code
    return /quota|storage.*full|exceeded the quota|disk.*full/i.test(e.message || '');
}

// A docset's index didn't open. Distinguish "not actually a docset / corrupt
// SQLite" (the file is wrong) from a transient read failure (the bytes didn't
// arrive). Used to phrase the surfaced load-error notice.
export function isCorruptIndexError(e) {
    if (!e) return false;
    return /not a database|file is not|malformed|deserialize|SQLITE_|CANTOPEN|disk image is malformed/i
        .test(e.message || '');
}

// Map an import / feed-install failure to one short, actionable sentence. These
// surface as an error toast; keep them to a single line a user can act on.
export function importErrorMessage(e) {
    if (isQuotaError(e)) {
        return 'Out of storage — remove a docset (⤓ Manage) to free space, then try again.';
    }
    const msg = (e && e.message) ? e.message : '';
    if (/not a .*docset|no .*Info\.plist|missing .*dsidx|no docsets? found/i.test(msg)) {
        return msg || 'That doesn’t look like a .docset bundle.';
    }
    if (/network|fetch|Failed to fetch|load failed|CORS/i.test(msg)) {
        return `${msg} — check the feed URL / download settings.`;
    }
    return msg || 'Import failed.';
}

// Classify a FATAL boot error into a titled screen ({title, detail, hint}).
// `caps` lets the classifier blame a missing capability when the raw error is
// opaque (e.g. sqlite3InitModule throwing in a browser with no WASM).
export function classifyBootError(e, caps = {}) {
    if (caps.webAssembly === false || !supportsWebAssembly()) {
        return {
            title: 'Unsupported browser',
            detail: 'This app needs WebAssembly to run its search engine, and this browser doesn’t provide it.',
            hint: 'Use a current version of Chrome, Edge, Firefox, or Safari.',
        };
    }
    if (isQuotaError(e)) {
        return {
            title: 'Out of storage',
            detail: 'There isn’t enough free space to set up the docset library.',
            hint: 'Free up disk space (or clear this site’s data), then reload.',
        };
    }
    return {
        title: 'Couldn’t load',
        detail: (e && e.message) ? e.message : String(e),
        hint: 'Reload the page. If this keeps happening, your browser may be unsupported.',
    };
}

// The persistent banner shown when the offline/storage backend is unavailable
// but the app can still run read-only against the built-in docsets. `caps` is a
// snapshot of what the environment offers; returns {title, detail} or null when
// everything needed is present (so the caller can `const n = degradedNotice(...);
// if (n) addBanner(n)`). `swSupported` distinguishes "no Service Worker API" from
// "the worker failed to start".
export function degradedNotice(caps = {}) {
    const { secureContext = true, opfs = true, serviceWorker = true, swSupported = true } = caps;
    if (opfs && serviceWorker) return null;              // fully capable — no banner

    let detail;
    if (!secureContext) {
        detail = 'This page isn’t in a secure context (HTTPS or localhost), so offline storage is turned off.';
    } else if (!opfs) {
        detail = 'This browser — or a private window — doesn’t allow origin-private storage, so docsets can’t be saved.';
    } else if (!swSupported) {
        detail = 'This browser has no Service Worker support, so offline mode is unavailable.';
    } else {
        detail = 'The Service Worker didn’t start, so offline mode is unavailable.';
    }
    return {
        title: 'Limited mode',
        detail: `${detail} You can search the built-in docsets, but importing and offline use are disabled.`,
    };
}

// The notice for docsets that failed to open at boot (createRegistry skips them
// so one bad bundle doesn't sink the app — but the skip must be visible, not a
// silent console.error). `failures` is [{ id, name, error }]. Returns
// {title, detail} or null when nothing failed.
export function loadErrorNotice(failures = []) {
    if (!failures.length) return null;
    const names = failures.map((f) => f.name || f.id).join(', ');
    const anyCorrupt = failures.some((f) => isCorruptIndexError(f.error));
    const n = failures.length;
    return {
        title: n === 1 ? 'A docset couldn’t be opened' : `${n} docsets couldn’t be opened`,
        detail: anyCorrupt
            ? `${names} — the index looks corrupt or isn’t a valid docset. The rest loaded normally; try re-importing the affected one.`
            : `${names} — couldn’t be read. The rest loaded normally.`,
    };
}
