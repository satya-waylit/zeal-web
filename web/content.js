// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Resting states for the reading pane: the welcome (docs installed) and the
// empty state (nothing installed). Actual documentation is real HTML read out of
// each docset's docdb into a sandboxed frame (see app.js openDoc).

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

// The pane when nothing is installed: the app ships no docs, so point the user
// at the catalog ("Browse docs" opens it — app.js handles [data-browse]).
export function renderEmpty() {
    return `
    <div class="welcome empty">
        <div class="wmark">⌕</div>
        <h2>No docs yet</h2>
        <p>Add documentation to start searching.</p>
        <button class="cat-btn primary" type="button" data-browse>Browse docs</button>
    </div>`;
}
