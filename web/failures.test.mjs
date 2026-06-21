// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Unit tests for the failure-classification module (failures.mjs, ROADMAP P1
// "graceful degradation"). Pure functions → runs under node, no browser. These
// pin the WORDS and the BRANCHES users see: which error becomes a fatal screen,
// a persistent banner, or a friendly toast. app.js only renders what these
// return, so covering them here covers the failure UX's decisions.

import {
    supportsWebAssembly, isQuotaError, isCorruptIndexError,
    importErrorMessage, classifyBootError, degradedNotice, loadErrorNotice,
} from './failures.mjs';

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } }
function has(str, sub, msg) { ok(typeof str === 'string' && str.includes(sub), `${msg} (got ${JSON.stringify(str)})`); }

// A DOMException-like quota error (matches what OPFS writes throw).
const quota = Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError', code: 22 });

// ── supportsWebAssembly ───────────────────────────────────────────────────────
ok(supportsWebAssembly() === true, 'WebAssembly present under node');

// ── isQuotaError ──────────────────────────────────────────────────────────────
ok(isQuotaError(quota) === true, 'quota: by name+code');
ok(isQuotaError({ name: 'QuotaExceededError' }) === true, 'quota: name-only');
ok(isQuotaError({ code: 22 }) === true, 'quota: legacy code-only');
ok(isQuotaError(new Error('write failed: storage is full')) === true, 'quota: message match');
ok(isQuotaError(new Error('not a database')) === false, 'quota: unrelated error is not quota');
ok(isQuotaError(null) === false, 'quota: null is safe');

// ── isCorruptIndexError ───────────────────────────────────────────────────────
ok(isCorruptIndexError(new Error('file is not a database')) === true, 'corrupt: "not a database"');
ok(isCorruptIndexError(new Error('SQLITE_CANTOPEN: unable to open')) === true, 'corrupt: SQLITE_ code');
ok(isCorruptIndexError(new Error('disk image is malformed')) === true, 'corrupt: malformed');
ok(isCorruptIndexError(quota) === false, 'corrupt: a quota error is not a corrupt index');

// ── importErrorMessage ────────────────────────────────────────────────────────
has(importErrorMessage(quota), 'Out of storage', 'import: quota → out of storage');
has(importErrorMessage(quota), 'Manage', 'import: quota points at Manage');
has(importErrorMessage(new Error('not a .docset bundle')), 'docset', 'import: not-a-docset passthrough');
has(importErrorMessage(new Error('Failed to fetch')), 'feed URL', 'import: network → feed hint');
ok(importErrorMessage(new Error('boom')) === 'boom', 'import: generic message passthrough');
ok(importErrorMessage({}) === 'Import failed.', 'import: empty error → default');

// ── classifyBootError ─────────────────────────────────────────────────────────
let c = classifyBootError(new Error('whatever'), { webAssembly: false });
has(c.title, 'Unsupported', 'boot: no-WASM → unsupported browser');
has(c.hint, 'Chrome', 'boot: unsupported names real browsers');

c = classifyBootError(quota, { webAssembly: true });
has(c.title, 'Out of storage', 'boot: quota → out of storage screen');
has(c.hint, 'reload', 'boot: quota hint mentions reload') || has(c.hint, 'Free up', 'boot: quota hint actionable');

c = classifyBootError(new Error('registry exploded'), { webAssembly: true });
has(c.title, 'Couldn’t load', 'boot: generic → couldn’t load');
has(c.detail, 'registry exploded', 'boot: generic keeps the raw message');

// ── degradedNotice ────────────────────────────────────────────────────────────
ok(degradedNotice({ opfs: true, serviceWorker: true }) === null, 'degraded: fully capable → no banner');

let d = degradedNotice({ opfs: false, serviceWorker: true, secureContext: true });
has(d.detail, 'origin-private storage', 'degraded: no OPFS → private-storage wording');
has(d.detail, 'importing', 'degraded: explains what is disabled');

d = degradedNotice({ opfs: true, serviceWorker: false, swSupported: false, secureContext: true });
has(d.detail, 'no Service Worker support', 'degraded: no SW API wording');

d = degradedNotice({ opfs: true, serviceWorker: false, swSupported: true, secureContext: true });
has(d.detail, 'didn’t start', 'degraded: SW registration failed wording');

d = degradedNotice({ opfs: false, serviceWorker: false, secureContext: false });
has(d.detail, 'secure context', 'degraded: insecure context takes priority');

// ── loadErrorNotice ───────────────────────────────────────────────────────────
ok(loadErrorNotice([]) === null, 'load: no failures → no notice');

let n = loadErrorNotice([{ id: 'py', name: 'Python', error: new Error('file is not a database') }]);
has(n.title, 'A docset', 'load: single failure → singular title');
has(n.detail, 'Python', 'load: names the failed docset');
has(n.detail, 'corrupt', 'load: corrupt index → corrupt wording');

n = loadErrorNotice([
    { id: 'py', name: 'Python', error: new Error('network blip') },
    { id: 'go', name: 'Go', error: new Error('network blip') },
]);
has(n.title, '2 docsets', 'load: multiple failures → counted title');
has(n.detail, 'Python, Go', 'load: lists all failed docsets');

// ── summary ───────────────────────────────────────────────────────────────────
console.log(`\nfailures.test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
