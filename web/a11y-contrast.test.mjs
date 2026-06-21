// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Accessibility contrast audit (ROADMAP P1 a11y). Parses the design tokens out of
// styles.css and asserts every text/background pairing the UI actually paints
// meets WCAG 2.1 AA: 4.5:1 for normal text, 3:1 for large text (>=18px, or >=14px
// bold) and for UI component boundaries (focus ring, sigil/dot chips). This runs
// under plain `node` like the other unit suites — the values it checks are the
// real CSS custom properties, so a token regression that dims text below AA fails
// the build instead of silently shipping.
//
// Why parse the CSS instead of hard-coding the hexes: the test then guards the
// actual file. Change --ink-3 in styles.css and this re-derives the ratios.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
// Strip CSS comments first: a `/* … */` sharing a `;`-delimited fragment with a
// declaration (e.g. the `/* light theme */` note right before `--bg`) would
// otherwise hide that token from the line parser below.
const css = readFileSync(join(here, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// ── token extraction ─────────────────────────────────────────────────────────
// Pull every `--name: value;` declaration from a specific selector's block. The
// base palette + sigil hues both live in `:root {…}` blocks (there are two), and
// the dark overrides live in `html[data-theme="dark"] {…}` blocks (also two).
function tokensFor(selector) {
    const out = {};
    // Match each `selector { … }` block (non-greedy body, no nested braces here).
    const re = new RegExp(`${selector.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
    let m;
    while ((m = re.exec(css))) {
        for (const decl of m[1].split(';')) {
            const d = decl.match(/^\s*(--[\w-]+)\s*:\s*(.+?)\s*$/);
            if (d) out[d[1]] = d[2];
        }
    }
    return out;
}

const light = tokensFor(':root');
const dark = { ...light, ...tokensFor('html\\[data-theme="dark"\\]') }; // dark inherits light, overrides win

// ── color math (WCAG 2.1) ────────────────────────────────────────────────────
function parseHex(hex) {
    let h = hex.trim().replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function relLum([r, g, b]) {
    const lin = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrast(fgHex, bgHex) {
    const a = relLum(parseHex(fgHex));
    const b = relLum(parseHex(bgHex));
    const [hi, lo] = a > b ? [a, b] : [b, a];
    return (hi + 0.05) / (lo + 0.05);
}

// ── what the UI actually paints ──────────────────────────────────────────────
// Each check names the real CSS rule it stands in for, so a failure points at
// the thing to fix. `min` is 4.5 for normal body text, 3.0 for large/bold text
// and non-text UI affordances (focus ring, brand dots, sigil glyph borders).
const CHECKS = [
    // Primary + secondary prose on each surface it sits on.
    ['--ink', '--bg', 4.5, 'body text on app background'],
    ['--ink', '--panel', 4.5, 'result name / reader text on panel'],
    ['--ink', '--rail', 4.5, 'active rail label on rail'],
    ['--ink', '--panel-sunken', 4.5, 'code/pre text on sunken panel'],
    ['--ink-2', '--bg', 4.5, '.doc p prose (14px) on background'],
    ['--ink-2', '--panel', 4.5, 'rail-item label / sub-bold on panel'],
    ['--ink-2', '--rail', 4.5, 'rail-item label on rail'],
    ['--ink-2', '--panel-sunken', 4.5, 'secondary text on sunken panel'],
    // ink-3 carries small de-emphasized text (rail counts, results-meta, .sub,
    // placeholders, hints) — all <14px, so it must clear 4.5, not just 3.0.
    ['--ink-3', '--bg', 4.5, 'meta/hint small text on background'],
    ['--ink-3', '--panel', 4.5, 'rail count / result .sub on panel'],
    ['--ink-3', '--rail', 4.5, 'rail section head + count on rail'],
    // Accent text: the timing readout (.ms, 11px) and catalog button hover label.
    ['--accent', '--panel', 4.5, 'accent text (.ms readout) on panel'],
    ['--accent', '--bg', 4.5, 'accent text on background'],
    // Accent as a fill needs legible text ON it (welcome wmark, .cat-btn.primary).
    ['--accent-ink', '--accent', 4.5, 'text on the accent fill'],
    // The fuzzy-match highlight on result names.
    ['--hl', '--panel', 4.5, 'fuzzy highlight on result name'],
    // Type-sigil glyphs: 11px bold mono — large-ish + bold, AA allows 3.0, but
    // they read as small, so hold them to 3.0 (component) against the panel they
    // render on (sigil bg is a ~14% tint of the same hue, ≈ panel).
    ['--t-method', '--panel', 3.0, 'method sigil glyph'],
    ['--t-function', '--panel', 3.0, 'function sigil glyph'],
    ['--t-class', '--panel', 3.0, 'class sigil glyph'],
    ['--t-constant', '--panel', 3.0, 'constant sigil glyph'],
    ['--t-property', '--panel', 3.0, 'property sigil glyph + ✓ Installed'],
    ['--t-enum', '--panel', 3.0, 'enum sigil glyph + error accents'],
    ['--t-macro', '--panel', 3.0, 'macro sigil glyph + warn banner'],
    ['--t-namespace', '--panel', 3.0, 'namespace sigil glyph'],
    ['--t-guide', '--panel', 3.0, 'guide sigil glyph'],
    // Focus ring must be a discernible non-text UI affordance (3:1) on every
    // surface a focusable control can sit on.
    ['--accent', '--rail', 3.0, 'focus ring on rail controls'],
    ['--accent', '--panel-sunken', 3.0, 'focus ring on sunken inputs/buttons'],
];

// ── run ──────────────────────────────────────────────────────────────────────
let pass = 0;
let fail = 0;
const rows = [];
for (const [name, themeTokens] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg, min, label] of CHECKS) {
        const fgv = themeTokens[fg];
        const bgv = themeTokens[bg];
        if (!fgv || !bgv) { console.error(`MISSING token ${fg}/${bg} (${name})`); fail++; continue; }
        const ratio = contrast(fgv, bgv);
        const ok = ratio >= min;
        ok ? pass++ : fail++;
        rows.push([ok ? '✓' : '✗', name, ratio.toFixed(2), `${min}`, `${fg} on ${bg}`, label]);
    }
}

// Audit table (only print failures verbosely; summary always).
const bad = rows.filter((r) => r[0] === '✗');
if (bad.length) {
    console.log('FAILING contrast pairs:');
    for (const [, theme, ratio, min, pair, label] of bad) {
        console.log(`  ✗ [${theme}] ${ratio} < ${min}  ${pair}  — ${label}`);
    }
}
console.log(`\nContrast audit: ${pass} passed, ${fail} failed (${rows.length} checks across light+dark).`);
process.exit(fail ? 1 : 0);
