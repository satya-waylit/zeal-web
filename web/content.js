// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Empty-state for the reading pane. Actual documentation is real HTML loaded
// into a sandboxed frame (see app.js openDoc + the real .docset Documents/
// trees produced by make-bundles.mjs, served via registry.mjs pathToUrl).

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

export function renderWelcome(total, examples, canImport = false) {
    const chips = examples.map((q) => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join('');
    // When FS-import is available (OPFS/SW backend), nudge the user toward adding
    // their own docsets — the M5 acquisition path (the rail's + does the work).
    const importHint = canImport
        ? `<p class="welcome-import">Have your own docsets? Use <span class="kbdlike">+</span> next to
            <strong>Docsets</strong> to import an unpacked <code>.docset</code> folder from your disk.</p>`
        : '';
    return `
    <div class="welcome">
        <div class="wmark">⌕</div>
        <h2>${total.toLocaleString()} symbols, offline</h2>
        <p>Start typing to fuzzy-search every docset. Matches rank by relevance and the matched characters light up as you go.</p>
        <div class="chips">${chips}</div>
        ${importHint}
        <div class="hint">
            <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
            <span><kbd>↵</kbd> open</span>
            <span><kbd>/</kbd> focus search</span>
        </div>
    </div>`;
}
