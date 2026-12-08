// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The doc browser, wired to the real search core AND a real multi-docset
// registry. @sqlite.org/sqlite-wasm runs the fuzzy search query with the
// zealScore UDF, once per docset; the registry merges results across
// docsets. Docset identity (name, brand color, icon) comes from each bundle's
// meta.json — there are no path heuristics here anymore (see registry.mjs).

import sqlite3InitModule from './vendor/sqlite3.mjs';
import { score, scoreFunction } from './fuzzy.mjs';
import { renderWelcome, renderEmpty } from './content.js';
import { createRegistry, splitPath, safeColor, validateDocDb } from './registry.mjs';
import * as opfs from './opfs.mjs';
import { docsetToDocDb } from './docset-convert.mjs';
import { loadCatalog, catalogRows, downloadVersion } from './catalog.mjs';
import { catalogUrl } from './config.mjs';
import {
    supportsDirectoryPicker, collectFromPicker, collectFromInput, collectFromZip,
} from './import.mjs';
import {
    supportsWebAssembly, classifyBootError, degradedNotice, loadErrorNotice, importErrorMessage,
    isQuotaError,
} from './failures.mjs';

const $ = (id) => document.getElementById(id);
const el = { q: $('q'), globalQ: $('global-q'), results: $('results'), content: $('content'),
    meta: $('meta'), docsetList: $('docsetList'), typeList: $('typeList'), dbstat: $('dbstat'),
    searchBox: $('searchBox'), themeBtn: $('themeBtn'), globalSearch: $('globalSearch'),
    fontmenu: $('fontmenu'), fontBtn: $('fontBtn'), fontPop: $('fontPop'), fontVal: $('fontVal'),
    docsetInput: $('docsetInput'), docsetZip: $('docsetZip'), toast: $('toast'),
    getDocsets: $('getDocsets'), catalog: $('catalog'), catalogBody: $('catalogBody'),
    banners: $('banners') };

// Type-sigil glyphs (Dash-style badges). Extended with the real types the M3
// bundles use (Builtin/Command/Variable) on top of the original set.
const SIGILS = {
    Method: { ch: 'M', v: 'method' }, Function: { ch: 'ƒ', v: 'function' },
    Class: { ch: 'C', v: 'class' }, Constant: { ch: 'K', v: 'constant' },
    Property: { ch: 'P', v: 'property' }, Enum: { ch: 'E', v: 'enum' },
    Guide: { ch: '¶', v: 'guide' }, Macro: { ch: '#', v: 'macro' },
    Namespace: { ch: 'N', v: 'namespace' },
    Builtin: { ch: 'B', v: 'function' }, Command: { ch: '$', v: 'macro' },
    Variable: { ch: 'V', v: 'property' },
};
function sigil(type) {
    const s = SIGILS[type] || { ch: type[0] || '?', v: 'default' };
    // aria-hidden: the glyph is a decorative type badge; the type name is always
    // present as adjacent text (result .sub / rail .label), so reading the letter
    // too is just noise for a screen reader.
    return { html: `<span class="sigil" aria-hidden="true" style="--sig:var(--t-${s.v})">${s.ch}</span>`, ch: s.ch, v: s.v };
}

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Render a symbol name with the fuzzy-matched characters highlighted.
function highlightName(name, query) {
    if (!query) return esc(name);
    const positions = [];
    score(query, name, positions);
    if (!positions.length) return esc(name);
    const hot = new Set(positions);
    let out = '';
    for (let i = 0; i < name.length; ++i) {
        out += hot.has(i) ? `<span class="hl">${esc(name[i])}</span>` : esc(name[i]);
    }
    return out;
}

// ------------------------------ State ------------------------------
let registry = null;
let allRows = [];          // every symbol across docsets (rail counts + browse)
let current = [];          // rows currently shown (post-filter)
let selected = -1;
let activeDocset = null;   // docset id or null
let activeType = null;     // type string or null
let lastQuery = '';
let searchSource = 'global'; // 'global' = topbar (all docsets), 'scoped' = pane (activeDocset only)
let opfsBackend = false;   // true when OPFS+SW serve docsets (FS-import requires it)
let sqlite = null;         // the initialized sqlite-wasm module (set in main); used
                           // to convert imported bundles to docdb.
const SUGGESTIONS = ['echo', 'string', 'expire', 'table', 'subscribe', 'trap'];

// The docset-relative file path for a row (minus any #fragment) — the key its
// page is stored under in the docdb.
function docRelPath(path) {
    return splitPath(path).file;
}

// ------------------------------ Search ------------------------------

// Update the pane search placeholder to reflect which docset is selected.
function updatePanePlaceholder() {
    if (!el.q) return;
    if (activeDocset) {
        const ds = registry?.docsets.find((d) => d.id === activeDocset);
        el.q.placeholder = ds ? `Search in ${ds.label}…` : 'Search in docset…';
    } else {
        el.q.placeholder = 'Select a docset…';
    }
}

// src: 'global' (topbar — all docsets) | 'scoped' (pane — activeDocset only).
// Passing src updates searchSource so subsequent re-queries (rail clicks, etc.)
// stay in the same mode without having to thread the value through every caller.
function query(text, src) {
    if (src !== undefined) searchSource = src;
    lastQuery = text.trim();

    const effectiveDocset = searchSource === 'scoped' ? activeDocset : null;
    const facet = (r) =>
        (!effectiveDocset || r.docset.id === effectiveDocset) &&
        (!activeType || r.type === activeType);

    let base, ms = 0;
    if (lastQuery) {
        // The search core: the fuzzy query + zealScore over sqlite-wasm,
        // run per docset and merged/re-sorted by the registry.
        const t0 = performance.now();
        base = registry.search(lastQuery);
        ms = performance.now() - t0;
        current = base.filter(facet);
    } else {
        // Empty query = browse. Filter the full in-memory set (not a capped SQL
        // scan) so small docsets/types aren't lost past a LIMIT.
        base = allRows;
        current = base.filter(facet).sort((a, b) => a.name.localeCompare(b.name));
    }

    renderResults({ search: Boolean(lastQuery), ms, raw: base.length });
    selected = current.length ? 0 : -1;
    applySelection(false);
}

function renderResults({ search, ms, raw }) {
    if (!current.length) {
        el.meta.innerHTML = `<span>nothing here</span>`;
        el.results.innerHTML = `<div class="empty-results">No symbols match
            ${lastQuery ? `<code>${esc(lastQuery)}</code>` : 'the current filters'}.<br>
            Try fewer characters or clear a filter.</div>`;
        return;
    }
    const scopedDs = searchSource === 'scoped' && activeDocset
        ? registry.docsets.find((d) => d.id === activeDocset) : null;
    const faceted = scopedDs || activeType;
    if (search) {
        el.meta.innerHTML =
            `<span>${raw} hit${raw === 1 ? '' : 's'}${faceted ? ` · ${current.length} shown` : ''}</span>` +
            `<span class="ms">${ms.toFixed(ms < 10 ? 1 : 0)}ms</span>`;
    } else {
        const scopeNote = scopedDs ? ` · ${esc(scopedDs.label)}` : '';
        el.meta.innerHTML = `<span>browsing ${current.length.toLocaleString()} symbol${current.length === 1 ? '' : 's'}${scopeNote}</span>`;
    }

    // A version badge only when the user has more than one version of a doc
    // installed — otherwise the version is noise.
    const perDoc = new Map();
    for (const d of registry.docsets) if (d.doc) perDoc.set(d.doc, (perDoc.get(d.doc) || 0) + 1);
    const frag = current.slice(0, 500).map((r, i) => {
        const ds = r.docset;
        const sg = sigil(r.type);
        const ver = ds.version && perDoc.get(ds.doc) > 1 ? ` <span class="ver">${esc(ds.version)}</span>` : '';
        return `<li class="result" id="opt-${i}" role="option" data-i="${i}" style="--brand:${ds.color}">
            ${sg.html}
            <span class="meta">
                <span class="name">${highlightName(r.name, lastQuery)}</span>
                <span class="sub"><b>${esc(r.type)}</b> · ${esc(ds.name)}${ver}</span>
            </span>
            <span class="docdot" aria-hidden="true"></span>
        </li>`;
    }).join('');
    el.results.innerHTML = frag;
}

function applySelection(scroll = true) {
    const nodes = el.results.querySelectorAll('.result');
    nodes.forEach((n, i) => n.setAttribute('aria-selected', String(i === selected)));
    // Combobox bookkeeping: the input keeps focus, so the active option is
    // announced via aria-activedescendant; aria-expanded tracks whether the
    // listbox currently has any options (ROADMAP P1 a11y, SPEC §11 M11).
    el.q.setAttribute('aria-expanded', current.length ? 'true' : 'false');
    const active = selected >= 0 ? nodes[selected] : null;
    if (active && active.id) el.q.setAttribute('aria-activedescendant', active.id);
    else el.q.removeAttribute('aria-activedescendant');
    if (selected >= 0 && current[selected]) {
        openDoc(current[selected]);
        if (scroll) active?.scrollIntoView({ block: 'nearest' });
    }
}

// ------------------------------ Reader ------------------------------
// The reading pane shows the docset's real HTML in a SANDBOXED frame — the web
// analogue of a local HTTP server. The HTML bytes are served by the Service
// Worker from OPFS (the resolveUrl seam builds the /zeal-docset/ URL; the host
// fetch() of it is SW-controlled), then loaded into the frame via `srcdoc`.
//
// Why srcdoc and not frame.src (the M4 reality the M3 stub mis-anticipated):
// a Service Worker is SAME-ORIGIN by definition — it cannot serve a frame from a
// "separate origin". Isolation instead comes from sandboxing the frame WITHOUT
// allow-same-origin (opaque/null origin). But the web platform DISABLES the SW
// inside such a frame: a sandboxed, non-same-origin iframe's own navigation/
// subresource requests bypass the controller entirely (whatwg/html#10585). So
// pointing frame.src at a /zeal-docset/ URL would miss the SW and hit the
// network (404). The correct realization: the HOST fetches the page + its CSS
// through the SW (host fetch IS controlled), inlines the CSS + local fonts, and
// hands the assembled document to the still-sandboxed frame via srcdoc. The
// frame needs no network and no SW of its own — and stays fully isolated.
//
// Sandbox contract (SPEC §7 security note) — UNCHANGED from M3:
//   - sandbox="allow-scripts" — scripts run the in-frame theme/link bridge.
//   - allow-same-origin WITHHELD → opaque origin → host can't touch the DOM; all
//     host↔frame interaction is postMessage only. srcdoc inherits the same
//     null origin under this sandbox, so isolation is identical.
//
// Bridge message contract (keep stable — also documented in make-bundles.mjs
// BOOTSTRAP; the inlined page's own <script> implements the frame side):
//   host  -> frame : { source:'zeal',       kind:'theme', theme:'light'|'dark' }
//   frame -> host  : { source:'zeal-frame', kind:'ready' }
//   frame -> host  : { source:'zeal-frame', kind:'navigate', path:'<docset-rel path>' }
let currentFrame = null;
let currentDocsetId = null;   // docset id of the page in the frame (for navigate)
let openToken = 0;            // guards against out-of-order async frame loads
const theme = () => document.documentElement.dataset.theme;

// Text size (M-ux): scales the WHOLE app — chrome and reader alike — via a `zoom`
// on the top-level document root, which also scales the sandboxed reader frame's
// rendered content. The shell sizes text in px (as do most docsets), so a root
// font-size wouldn't move them; zoom is the honest universal lever. Stored as a
// whole-number percent; the steps mirror the type-ramp in the topbar popover.
const FONT_KEY = 'zeal-font-scale';
const FONT_STEPS = [90, 100, 115, 135];
const fontPercent = () => {
    const p = parseInt(localStorage.getItem(FONT_KEY), 10);
    return FONT_STEPS.includes(p) ? p : 100;
};
const fontScale = () => fontPercent() / 100;

// ── Read-time asset inlining (real-docset breadth) ───────────────────────────
// A null-origin srcdoc frame can fetch NOTHING — no SW, no same-origin URLs. Our
// own bundles ship one self-contained ../_doc.css, but real third-party docsets
// (Sphinx, etc.) pull many relative assets: several stylesheets that @import more
// CSS, CSS url() images/fonts, <img> sources, external <script>s. None of those
// can load inside the frame. So we resolve every same-bundle subresource from the
// docset's docdb at read time and INLINE it — the build-time approach
// make-bundles.mjs takes for our pages, generalized to arbitrary docsets. The
// frame stays fully isolated (still no network, still opaque origin).

const ASSET_MIME = {
    css: 'text/css', png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif',
    ico: 'image/x-icon', bmp: 'image/bmp', woff: 'font/woff', woff2: 'font/woff2',
    ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
};
function guessMime(path) {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
    return ASSET_MIME[ext] || 'application/octet-stream';
}
// A reference we can't resolve from the bundle: a scheme (http:, data:, mailto:),
// a protocol-relative URL, or a pure in-page fragment. Left untouched.
function isExternalRef(ref) {
    return !ref || ref.startsWith('#') || ref.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(ref);
}
function dirOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
// Resolve a relative href/src against a bundle-relative directory, dropping any
// query/fragment and normalizing ./ and ../ — the result keys the docset store.
function joinDocPath(baseDir, ref) {
    ref = ref.split('#')[0].split('?')[0];
    const parts = baseDir ? baseDir.split('/') : [];
    for (const seg of ref.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') parts.pop();
        else parts.push(seg);
    }
    return parts.join('/');
}
function dataUri(bytes, mime) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return `data:${mime};base64,${btoa(bin)}`;
}
// String.replace with async replacers: run them all, then splice results back in
// the original match order.
async function replaceAsync(str, re, fn) {
    const jobs = [];
    str.replace(re, (...a) => { jobs.push(fn(...a)); return ''; });
    const vals = await Promise.all(jobs);
    let i = 0;
    return str.replace(re, () => vals[i++]);
}

// Read any docset file (page, stylesheet, image) out of the docset's docdb.
async function readAssetBytes(ds, relPath) {
    return ds.readFile(relPath);
}
async function readAssetText(ds, relPath) {
    const b = await readAssetBytes(ds, relPath);
    return b ? new TextDecoder().decode(b) : null;
}

// @font-face is stripped: a real docset's own faces point at same-origin URLs
// the null-origin frame can't fetch, so they'd just stall. We ship no fonts of
// our own to re-add — content falls back to the platform-native stacks.
const stripFontFace = (css) => css.replace(/@font-face\s*\{[^}]*\}/gi, '');

// Inline a stylesheet's own dependencies: recursively expand @import and turn
// url(...) image/font refs into data: URIs, all relative to the CSS file's path.
// `seen` breaks @import cycles.
async function inlineCssAssets(ds, cssText, cssRel, seen) {
    const cssDir = dirOf(cssRel);
    // @import "x";  /  @import url(x);  — expand first so its url()s resolve
    // against the imported file's own directory (handled by the recursion).
    cssText = await replaceAsync(cssText, /@import\s+(?:url\(\s*)?["']?([^"')]+)["']?\s*\)?[^;]*;/gi,
        async (_m, url) => {
            if (isExternalRef(url)) return '';
            const rel = joinDocPath(cssDir, url);
            if (seen.has(rel)) return '';
            seen.add(rel);
            const sub = await readAssetText(ds, rel);
            return sub == null ? '' : inlineCssAssets(ds, stripFontFace(sub), rel, seen);
        });
    // url(...) — images and fonts the rules reference.
    cssText = await replaceAsync(cssText, /url\(\s*["']?([^"')]+)["']?\s*\)/gi,
        async (m, url) => {
            if (isExternalRef(url)) return m;
            const bytes = await readAssetBytes(ds, joinDocPath(cssDir, url));
            return bytes ? `url(${dataUri(bytes, guessMime(url))})` : m;
        });
    return cssText;
}

// Frame-side nav/theme bridge for docsets that don't carry ours (make-bundles
// bakes BOOTSTRAP into our pages — real docsets have nothing). Same message
// contract; resolves a clicked relative href into a Documents-relative path the
// host can look up (registry.rowByPath). `pageDir` is Documents-relative.
function genericBridge(pageDir, fragment) {
    return `(function(){
  var DIR=${JSON.stringify(pageDir)}, FRAG=${JSON.stringify(fragment || '')};
  function norm(ref){ ref=ref.split('#')[0].split('?')[0]; if(!ref)return null;
    var parts=DIR?DIR.split('/'):[], segs=ref.split('/');
    for(var i=0;i<segs.length;i++){var s=segs[i]; if(s===''||s==='.')continue; if(s==='..')parts.pop(); else parts.push(s);}
    return parts.join('/'); }
  function jump(){ if(!FRAG)return; var t=document.getElementById(FRAG);
    if(!t){var n=document.getElementsByName(FRAG); t=n&&n[0];}
    if(t&&t.scrollIntoView)t.scrollIntoView(); }
  // Dark mode for docsets that ship no theme of their own. Upstream Zeal renders
  // docs dark via Chromium's engine-level ForceDarkMode (a Blink auto-dark pass);
  // a null-origin srcdoc frame can't flip that flag, so emulate its behaviour with
  // a CSS invert+hue-rotate filter, gated by the same heuristic Blink uses: only
  // darken pages that are themselves light, leave pages that paint their own dark
  // background as-authored, and never touch anything in light theme. Most real
  // docsets render light here (e.g. Dash's Django default.css forces the chrome
  // background off, so its pages are plain white) — those are the blinding ones
  // in a dark shell, and the ones this darkens.
  function lum(c){var m=c&&c.match(/[\\d.]+/g); if(!m||m.length<3)return null;
    if(m.length>3&&parseFloat(m[3])===0)return null;          // transparent: no signal
    return (0.2126*+m[0]+0.7152*+m[1]+0.0722*+m[2])/255; }
  function pageIsLight(){ var b=lum(getComputedStyle(document.body).backgroundColor);
    if(b==null)b=lum(getComputedStyle(document.documentElement).backgroundColor);
    return b==null||b>0.5; }                                  // default browser bg is white
  function ensureForceDarkStyle(){ if(document.getElementById('_zeal_forcedark'))return;
    var s=document.createElement('style'); s.id='_zeal_forcedark';
    // !important: Dash's default.css strips docset chrome with \`html,body{background:none!important}\`,
    // which would otherwise beat this backdrop and leave the inverted root transparent — the page's
    // own (light) canvas then shows through wherever content doesn't paint (white gutters on a wide
    // reader pane). Forcing the backdrop makes invert() yield a solid dark surface edge-to-edge.
    s.textContent='html.zeal-force-dark{filter:invert(1) hue-rotate(180deg);background:#fff !important}'
      +'html.zeal-force-dark img,html.zeal-force-dark picture,html.zeal-force-dark video,'
      +'html.zeal-force-dark canvas,html.zeal-force-dark svg,'
      +'html.zeal-force-dark [style*="background-image"]{filter:invert(1) hue-rotate(180deg)}';
    (document.head||document.documentElement).appendChild(s); }
  function applyTheme(t){ var de=document.documentElement; if(t)de.dataset.theme=t;
    ensureForceDarkStyle();
    de.classList.toggle('zeal-force-dark', de.dataset.theme==='dark' && !!document.body && pageIsLight()); }
  // Exposed so the synchronous body-start trigger that assembleDoc injects can land
  // the force-dark pass before the page paints (no flash of its own light canvas when
  // switching pages). Idempotent with the DOMContentLoaded call below. NOTE: keep the
  // literal tag names "b o d y" / "s c r i p t" out of this injected string — assembleDoc
  // matches the first such tag to place the trigger, and a stray match would mis-inject.
  self.zApplyTheme=applyTheme;
  addEventListener('message',function(e){var m=e.data;
    if(m&&m.source==='zeal'&&m.kind==='theme'&&m.theme){applyTheme(m.theme);}});
  addEventListener('click',function(e){
    var a=e.target.closest&&e.target.closest('a[href]'); if(!a)return;
    if(a.hasAttribute('data-path')){e.preventDefault();
      parent.postMessage({source:'zeal-frame',kind:'navigate',path:a.getAttribute('data-path')},'*');return;}
    var href=a.getAttribute('href');
    if(!href||href.charAt(0)==='#'||/^[a-z][a-z0-9+.-]*:/i.test(href)||href.indexOf('//')===0)return;
    e.preventDefault(); var p=norm(href), h=href.indexOf('#');
    if(p)parent.postMessage({source:'zeal-frame',kind:'navigate',path:p,
      fragment:h>=0?href.slice(h+1):''},'*');});
  addEventListener('DOMContentLoaded',function(){jump(); applyTheme();
    parent.postMessage({source:'zeal-frame',kind:'ready'},'*');});
})();`;
}

// Assemble the self-contained srcdoc document for a page: inline every same-bundle
// stylesheet (+ its @import/url deps), inline <img> sources, drop dead external
// scripts, prepend our data-URI fonts, and inject the bridge if the page lacks
// one. `row.path` is the docset-relative page path (its docdb key, see
// docRelPath); assets resolve relative to the page's directory.
async function assembleDoc(ds, row, html) {
    const pageRel = docRelPath(row.path);
    const pageDir = dirOf(pageRel);

    // 1. Inline same-bundle stylesheets; drop other <link>s (icons/preload can't
    //    load null-origin and would just 404 noisily).
    html = await replaceAsync(html, /<link\b[^>]*>/gi, async (tag) => {
        if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return '';
        const m = tag.match(/href\s*=\s*["']([^"']*)["']/i);
        if (!m || isExternalRef(m[1])) return '';
        const rel = joinDocPath(pageDir, m[1]);
        const css = await readAssetText(ds, rel);
        if (css == null) return '';
        return `<style>${await inlineCssAssets(ds, stripFontFace(css), rel, new Set([rel]))}</style>`;
    });

    // 2. Inline same-bundle <img> sources as data: URIs.
    html = await replaceAsync(html, /<img\b[^>]*>/gi, async (tag) => {
        const m = tag.match(/\bsrc\s*=\s*["']([^"']*)["']/i);
        if (!m || isExternalRef(m[1])) return tag;
        const bytes = await readAssetBytes(ds, joinDocPath(pageDir, m[1]));
        if (!bytes) return tag;
        return tag.replace(/\bsrc\s*=\s*["'][^"']*["']/i, `src="${dataUri(bytes, guessMime(m[1]))}"`);
    });

    // 3. Drop external <script src> — they can't load in the frame and only error.
    html = html.replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*["'][^>]*>\s*<\/script>/gi, '');

    // 4. Our data-URI fonts, and the bridge for pages that don't already carry it
    //    (ours announce themselves by posting source:'zeal-frame'). Real docsets
    //    put many symbols on one page, so the bridge scrolls to row.fragment (an
    //    apple_ref anchor) — mirrors pathToUrl's fragment derivation.
    const { file: docRel, frag } = splitPath(row.path, row.fragment);
    // Note: text size scales the whole app via a `zoom` on the top-level document
    // root, which also scales this frame's rendered content — so no per-frame zoom
    // is injected here (that would compound with the parent zoom).
    const injectBridge = !html.includes("source:'zeal-frame'");
    const head = `<style>${localFontFaces}</style>` +
        (injectBridge ? `<script>${genericBridge(dirOf(docRel), frag)}</script>` : '');
    let out = /<head[^>]*>/i.test(html)
        ? html.replace(/<head([^>]*)>/i, `<head$1>${head}`)
        : `${head}${html}`;
    // Land the theme/force-dark pass synchronously at the very start of <body>,
    // before the body paints — otherwise a light docset flashes its own white
    // canvas for the frame between first paint and DOMContentLoaded (when the
    // bridge's invert pass would otherwise apply). All CSS is inlined in <head>
    // above, so computed backgrounds are already final when <body> opens.
    if (injectBridge) {
        const trigger = '<script>self.zApplyTheme&&self.zApplyTheme()</script>';
        out = /<body[^>]*>/i.test(out)
            ? out.replace(/<body([^>]*)>/i, `<body$1>${trigger}`)
            : trigger + out;
    }
    return out;
}

// Extra @font-face CSS injected into the reader srcdoc frame. The app ships no
// web fonts — prose and code render in the platform-native stacks defined in
// _doc.css — so there is nothing to inline; this stays empty. (Kept as a named
// constant because the frame-head template and stripFontFace still reference
// it, and a real docset's own @font-face rules are stripped, not replaced.)
const localFontFaces = '';

function openDoc(row) {
    const ds = row.docset;
    currentDocsetId = ds.id;
    const token = ++openToken;
    el.content.innerHTML = `
        <div class="reader">
            <div class="reader-head">
                <span class="rh-dot" style="background:${ds.color}"></span>
                <span class="rh-ds">${esc(ds.label)}</span><span class="rh-sep">/</span>
                <span class="rh-type">${esc(row.type)}</span>
                <span class="rh-name">${esc(row.name)}</span>
            </div>
            <iframe class="reader-frame" title="${esc(row.name)}"
                    sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
        </div>`;
    const frame = el.content.querySelector('.reader-frame');
    currentFrame = frame;
    frame.addEventListener('load', () => { postTheme(frame); frame.classList.add('ready'); });
    document.body.classList.add('viewing');

    // Read the page out of the docdb, inline ALL of its same-bundle subresources
    // (assembleDoc), pre-apply the theme, and hand the self-contained doc to the
    // sandboxed frame via srcdoc.
    (async () => {
        try {
            const html = await readAssetText(ds, docRelPath(row.path));
            if (token !== openToken) return; // a newer open superseded this one
            if (html == null) throw new Error(`page not found: ${docRelPath(row.path)}`);
            const assembled = await assembleDoc(ds, row, html);
            if (token !== openToken) return; // assembleDoc awaits asset reads — recheck
            // The page's pre-paint script reads ?theme= from location.search; in a
            // srcdoc frame there is none, so set the theme attribute directly on
            // the inlined <html> too (belt-and-suspenders with the postMessage).
            let doc = assembled
                .replace(/<html([^>]*)\sdata-theme=["'][^"']*["']/i, '<html$1')
                .replace(/<html(\s|>)/i, `<html data-theme="${theme()}"$1`);
            frame.srcdoc = doc;
        } catch (e) {
            if (token !== openToken) return;
            frame.srcdoc = `<!doctype html><meta charset=utf-8><body style="font:14px system-ui;padding:24px;color:#888">Couldn't load this page.</body>`;
            console.error('[zeal] reader load failed:', e);
        }
    })();
}

// Push the current theme into a frame via postMessage (no DOM reach-in).
function postTheme(frame) {
    try { frame.contentWindow?.postMessage({ source: 'zeal', kind: 'theme', theme: theme() }, '*'); } catch { /* not ready */ }
}

// Frame -> host messages: cross-link navigation and readiness.
function onFrameMessage(e) {
    const m = e.data;
    if (!m || m.source !== 'zeal-frame') return;
    // Only trust messages from the current reader frame.
    if (!currentFrame || e.source !== currentFrame.contentWindow) return;
    if (m.kind === 'ready') { postTheme(currentFrame); return; }
    if (m.kind === 'navigate' && typeof m.path === 'string') {
        openByPath(currentDocsetId, m.path, typeof m.fragment === 'string' ? m.fragment : '');
    }
}

// Follow an in-page link. With a fragment, the entry that fragment names wins
// (many entries share one page); if no entry has it, open the page's entry
// scrolled to the link's fragment. A page with no index entry at all (common in
// DevDocs output) still opens, as a synthetic "Page" row, if the file exists.
async function openByPath(docsetId, path, fragment = '') {
    const row = registry.rowByPath(docsetId, path, fragment);
    const frag = splitPath(path, fragment).frag;
    if (!row) {
        // Reserve a navigation before the read, so a later navigation (another
        // link, a result, or a slower/faster page read) supersedes this one.
        const token = ++openToken;
        const page = await pageRow(docsetId, path, frag);
        if (page && token === openToken) { clearSelection(); openDoc(page); }
        return;
    }
    if (frag && splitPath(row.path, row.fragment).frag !== frag) {
        clearSelection();
        openDoc({ ...row, fragment: frag });
        return;
    }
    // Match by value: in search mode `current` holds fresh row objects from
    // registry.search(), not the registry's own rows that rowByPath returns.
    const idx = current.findIndex((r) => r.docset.id === docsetId && r.path === row.path
        && (r.fragment || '') === (row.fragment || ''));
    if (idx >= 0) { selected = idx; applySelection(); }
    else { clearSelection(); openDoc(row); } // outside the current result set — just open it
}

// The reader now shows something that isn't the selected result: drop the
// selection so the list doesn't claim otherwise (applySelection with -1 opens nothing).
function clearSelection() {
    if (selected < 0) return;
    selected = -1;
    applySelection(false);
}

// A row for a docset page that has no index entry, or null when the file isn't
// in the docset. Named after the page's first heading, else its <title>, else
// its file name.
async function pageRow(docsetId, path, frag) {
    const ds = registry.docsets.find((d) => d.id === docsetId);
    const file = docRelPath(path);
    // Only pages: a link to an image or archive isn't something the reader shows.
    if (!ds || !/\.x?html?$/i.test(file)) return null;
    let html;
    try { html = await readAssetText(ds, file); } catch (e) { console.error('[zeal] link target read failed:', e); return null; }
    if (html == null) return null;
    // Inert parse (no scripts run, nothing loads) just to read the text.
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const text = (n) => (n?.textContent || '').replace(/\s+/g, ' ').trim();
    const name = text(doc.querySelector('h1')) || text(doc.querySelector('title')) || file.split('/').pop();
    return { name, type: 'Page', path: file, fragment: frag || null, docset: ds };
}

// ------------------------------ Rail ------------------------------
function buildRail() {
    const tyCounts = new Map();
    for (const r of allRows) tyCounts.set(r.type, (tyCounts.get(r.type) || 0) + 1);

    // Docsets: driven entirely by the real registry (name + brand color + icon
    // from meta.json). No heuristics. Each facet is a real <button> toggle
    // (aria-pressed) so it's keyboard-operable and announced correctly — these
    // filter the result set on/off rather than being a single-select list (a11y).
    el.docsetList.innerHTML = registry.docsets
        .map((d) => `<li><button class="rail-item" type="button" data-docset="${esc(d.id)}" aria-pressed="false" style="--brand:${d.color}">
            <span class="dot" aria-hidden="true"></span><span class="label">${esc(d.label)}</span>
            <span class="count">${d.rows.length}</span></button></li>`).join('');

    // Types: aggregated across all docsets.
    el.typeList.innerHTML = [...tyCounts.entries()].sort((a, b) => b[1] - a[1])
        .map(([type, n]) => {
            const sg = sigil(type);
            return `<li><button class="rail-item" type="button" data-type="${esc(type)}" aria-pressed="false">
                ${sg.html}<span class="label">${esc(type)}</span>
                <span class="count">${n}</span></button></li>`;
        }).join('');
}

function toggleFacet(kind, value, node) {
    const list = kind === 'docset' ? el.docsetList : el.typeList;
    if (kind === 'docset') {
        activeDocset = activeDocset === value ? null : value;
        // Rail docset selection drives the pane: switch to scoped mode so the
        // pane results immediately reflect the chosen docset.
        searchSource = 'scoped';
        updatePanePlaceholder();
    } else {
        activeType = activeType === value ? null : value;
    }
    const activeVal = kind === 'docset' ? activeDocset : activeType;
    list.querySelectorAll('.rail-item').forEach((n) =>
        n.setAttribute('aria-pressed', String(n === node && activeVal !== null)));
    query(el.q.value, 'scoped');
}

// ------------------------------ FS-import (M5, SPEC §9.1) ------------------------------
// Add a docset from the local filesystem into OPFS, live (no reload). The picker
// + traversal + plist parsing live in import.mjs; here we drive the UI: read the
// bundle, convert it to one docdb file (docset-convert.mjs), install it into OPFS
// (opfs.installDocDb), register it in the live registry, then rebuild the rail
// and re-run the current query so it appears immediately.

// A small transient toast (status/success/error). Auto-dismisses unless sticky.
let toastTimer = 0;
function toast(msg, kind = 'info', sticky = false) {
    if (!el.toast) return;
    clearTimeout(toastTimer);
    el.toast.className = `toast show ${kind}`;
    el.toast.textContent = msg;
    if (!sticky) toastTimer = setTimeout(() => { el.toast.className = 'toast'; }, 3200);
}

// A persistent, dismissible banner for non-transient failures (degraded mode,
// docsets that failed to load) — the difference between "demo" and "product" is
// that these are real UI, not a console.error (ROADMAP P1). `kind` styles the
// strip ('warn' | 'err'); the message stays until the user dismisses it. The
// content of {title, detail} comes from failures.mjs so the wording is tested.
function addBanner({ title, detail }, kind = 'warn') {
    if (!el.banners) return;
    el.banners.hidden = false;
    const item = document.createElement('div');
    item.className = `banner banner-${kind}`;
    item.innerHTML =
        `<span class="banner-text"><strong>${esc(title)}</strong> ${esc(detail)}</span>` +
        `<button class="banner-x" type="button" aria-label="Dismiss">✕</button>`;
    item.querySelector('.banner-x').addEventListener('click', () => {
        item.remove();
        if (!el.banners.children.length) el.banners.hidden = true;
    });
    el.banners.appendChild(item);
}

// A full-pane FATAL screen for errors that prevent the app from running at all
// (no WebAssembly, out of storage at boot, a crash before search is live).
// Replaces the bare "Couldn't load" string the boot catch used to print.
function showFatal({ title, detail, hint }) {
    if (el.dbstat) el.dbstat.textContent = 'load error';
    if (el.q) el.q.placeholder = 'unavailable';
    if (!el.content) return;
    el.content.innerHTML = `
    <div class="welcome fatal">
        <div class="wmark">⚠</div>
        <h2>${esc(title)}</h2>
        <p>${esc(detail)}</p>
        ${hint ? `<p class="fatal-hint">${esc(hint)}</p>` : ''}
    </div>`;
}

let importing = false;
// Convert a collected .docset bundle (import.mjs) to one docdb file, install it
// into OPFS, and add it to the live registry — no reload. Used by every local
// import source (folder picker, .zip, dropped .zip).
async function importCollected(collected) {
    if (!collected) return;                      // user cancelled the OS picker
    const { meta, stats } = collected;
    toast(`Importing ${meta.name} — converting ${stats.files} files…`, 'info', true);
    const bytes = await docsetToDocDb(sqlite, collected);
    const entry = await opfs.installDocDb(meta, bytes);
    await registry.addDocset(entry);

    refreshDocsetViews();
    const kb = Math.max(1, Math.round(stats.bytes / 1024));
    toast(`Imported ${meta.name} — ${stats.files} files, ${kb.toLocaleString()} KB`, 'ok');
}

// Re-sync the in-memory views + chrome after any docset change (import, catalog
// install, update, remove) — no page reload. Shared by every acquisition and
// lifecycle path so they all leave the UI consistent.
function refreshDocsetViews() {
    allRows = registry.allRows();
    const total = registry.totalSymbols;
    const nds = registry.docsets.length;
    el.dbstat.textContent = `${total.toLocaleString()} symbols · ${nds} docset${nds === 1 ? '' : 's'} · offline`;
    el.globalQ.placeholder = `Search ${total.toLocaleString()} symbols…`;
    updatePanePlaceholder();
    buildRail();
    // Re-run in current mode so added/removed docsets are reflected in results.
    const activeText = searchSource === 'scoped' ? el.q.value : el.globalQ.value;
    query(activeText);
    // Swap between the empty state and the welcome as docs come and go.
    if (!nds) showHome();
    else if (el.content.querySelector('.welcome.empty')) showHome();
}

// The reading pane's resting state: the welcome when docs are installed,
// otherwise the "No docs yet" empty state.
function showHome() {
    currentFrame = null;
    document.body.classList.remove('viewing');
    el.content.innerHTML = registry.docsets.length
        ? renderWelcome(registry.totalSymbols, SUGGESTIONS, opfsBackend)
        : renderEmpty();
}

// Run an import from one of the pickers, guarding against concurrent runs and
// surfacing a clear error for the common failures (not-a-docset, etc.).
async function runImport(source) {
    if (importing) return;
    if (!opfsBackend) {
        toast('Importing needs the OPFS/Service-Worker backend (unavailable here).', 'err');
        return;
    }
    importing = true;
    try {
        const existingIds = new Set(registry.docsets.map((d) => d.id));
        const onProgress = ({ done, total }) =>
            toast(`Reading ${done}/${total} files…`, 'info', true);
        // Three sources funnel into the one collect routine: the OS directory
        // picker ('picker'), a dropped/picked .zip (a File), or the
        // webkitdirectory fallback (a FileList).
        let collected;
        if (source === 'picker') collected = await collectFromPicker({ existingIds, onProgress });
        else if (source instanceof File) collected = await collectFromZip(source, { existingIds, onProgress });
        else collected = await collectFromInput(source, { existingIds, onProgress });
        await importCollected(collected);
    } catch (e) {
        console.error('[zeal] import failed:', e);
        toast(importErrorMessage(e), 'err');
    } finally {
        importing = false;
        if (el.docsetInput) el.docsetInput.value = '';   // allow re-picking the same folder
        if (el.docsetZip) el.docsetZip.value = '';       // …and the same .zip
    }
}

// Open the OS file picker for a single zipped .docset. Chromium uses the File
// System Access open-file picker; other browsers use the hidden #docsetZip input
// (a directory input can't also accept files, hence the separate control).
async function pickZipFile() {
    if (typeof window.showOpenFilePicker === 'function') {
        let handles;
        try {
            handles = await window.showOpenFilePicker({
                id: 'zeal-docset-zip', multiple: false,
                types: [{ description: 'Zipped docset', accept: { 'application/zip': ['.zip'] } }],
            });
        } catch (e) { if (e && e.name === 'AbortError') return; throw e; }
        if (handles && handles[0]) runImport(await handles[0].getFile());
    } else {
        el.docsetZip?.click();
    }
}

// Open the OS folder picker for an unpacked .docset directory.
function pickFolder() {
    if (supportsDirectoryPicker()) runImport('picker');
    else el.docsetInput?.click();
}

// Wire the import controls. The modal's "Add from local files" buttons call
// pickFolder()/pickZipFile() directly; fallback inputs and drag-drop always fire.
function wireImport() {
    if (supportsDirectoryPicker() && el.docsetInput) el.docsetInput.hidden = true;

    // Fallback inputs (non-Chromium): folder picker + zip picker.
    el.docsetInput?.addEventListener('change', (e) => {
        if (e.target.files && e.target.files.length) runImport(e.target.files);
    });
    el.docsetZip?.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) runImport(f);
    });

    // The fast path on every browser: drop a zipped .docset onto the Docsets
    // rail. A single .zip is one transfer the browser inflates locally (see
    // import.mjs parseZip) — far quicker to pick than walking a whole folder.
    const zone = el.docsetList?.closest('.rail-section');
    if (zone) {
        const pickZip = (dt) => [...(dt?.files || [])].find((f) => /\.zip$/i.test(f.name));
        zone.addEventListener('dragover', (e) => {
            if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); zone.classList.add('dropping'); }
        });
        zone.addEventListener('dragleave', (e) => {
            if (e.target === zone) zone.classList.remove('dropping');
        });
        zone.addEventListener('drop', (e) => {
            e.preventDefault();
            zone.classList.remove('dropping');
            const zip = pickZip(e.dataTransfer);
            if (zip) runImport(zip);
            else toast('Drop a zipped .docset (a single .zip file).', 'err');
        });
    }
}

// ------------------------------ Add-docs dialog + lifecycle (M5 §9.2) ------------------------------
// Three parts: the docs catalog (one row per doc, one chip per version — click
// to enable, disable or update), installed docs the catalog doesn't list (local
// imports; remove), and local import (folder / .zip). A storage line sits at
// the foot.

const escAttr = (s) => esc(s).replace(/"/g, '&quot;');

// The loaded catalog (or why it failed), the URL it came from, the rows last
// rendered, and the version ids mid-download/removal. Reloaded every time the
// dialog opens, so a newly published build shows as an update without a reload.
// `unset` is true when no catalog URL is configured at all (nothing to fetch).
const cat = { data: null, error: null, unset: false, loading: false, url: '', rows: [], busy: new Set() };

// The effective catalog URL, absolute ('' when none is configured).
function resolvedCatalogUrl() {
    const raw = catalogUrl();
    return raw ? new URL(raw, location.href).href : '';
}

// Bumped by every refresh: only the latest fetch may write `cat`, so a slow
// earlier request (or one for a URL since cleared) can't overwrite newer state.
let catalogGen = 0;
async function refreshCatalog() {
    const gen = ++catalogGen;
    cat.url = resolvedCatalogUrl();
    cat.unset = !cat.url;
    if (cat.unset) {
        // No catalog configured: not an error, and nothing to retry.
        cat.data = null;
        cat.error = null;
        cat.loading = false;
        renderCatalog();
        return;
    }
    cat.loading = true;
    renderCatalog();
    let data = null, error = null;
    try { data = await loadCatalog(cat.url); }
    catch (e) { error = e; }
    if (gen !== catalogGen) return; // superseded while fetching
    if (error) console.warn('[zeal] docs catalog unavailable:', error);
    cat.data = data;
    cat.error = error;
    cat.loading = false;
    renderCatalog();
}

// Remove an installed docset. Deletes its OPFS directory + manifest entry, drops
// it from the live registry (closing its docdb), and re-syncs the UI.
async function removeDocsetUI(id) {
    const label = registry.docsets.find((d) => d.id === id)?.label || id;
    await opfs.removeDocset(id);
    registry.removeDocset(id);
    if (activeDocset === id) activeDocset = null;
    refreshDocsetViews();
    toast(`Removed ${label}.`, 'ok');
    renderCatalog();
}

function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

// Throw unless these bytes are a docdb the registry can load and search — the
// registry's own check, run before anything is written, so a bad file never
// replaces a working one.
function checkDocDb(bytes) {
    validateDocDb(sqlite, bytes);
}

// Download, verify and install one catalog version (a new one, or an update of
// an installed one). The installed copy is only touched once the new bytes are
// downloaded, sha256-checked and opened, so a failure leaves it as it was.
async function installVersion(row, chip) {
    const { entry } = chip;
    const label = `${row.name} ${entry.version}`;
    if (cat.busy.has(entry.id)) return;
    if (!opfsBackend) {
        toast('Adding docs needs the OPFS/Service-Worker backend (unavailable here).', 'err');
        return;
    }
    // Claimed synchronously, before the first await, so a double click (or a
    // chip click during a row update) can't start a second download.
    cat.busy.add(entry.id);
    // Ask for twice the file size free: the download is held in memory and then
    // written to OPFS, and an update keeps the old copy until the new one is in.
    const needed = entry.size * 2;
    const noRoom = `Not enough storage for ${label} (${fmtBytes(needed)} needed)`;
    const updating = chip.state === 'update';
    try {
        const est = await opfs.estimate();
        if (est && est.quota != null && needed > est.quota - (est.usage || 0)) {
            toast(noRoom, 'err');
            return;
        }
        renderCatalog();
        toast(`${updating ? 'Updating' : 'Downloading'} ${label}…`, 'info', true);
        const bytes = await downloadVersion(entry);
        checkDocDb(bytes);
        const meta = await opfs.installDocDb({
            id: entry.id, name: row.name, color: safeColor(row.color), icon: row.icon,
            doc: row.doc, version: entry.version, release: entry.release,
            sha256: entry.sha256, catalogUrl: cat.url,
        }, bytes);
        await registry.addDocset(meta);
        refreshDocsetViews();
        toast(`${updating ? 'Updated' : 'Added'} ${label}.`, 'ok');
    } catch (e) {
        console.error(`[zeal] ${updating ? 'update' : 'download'} of ${entry.id} failed:`, e);
        toast(isQuotaError(e) ? noRoom : `Couldn't download ${label}. Try again.`, 'err');
    } finally {
        cat.busy.delete(entry.id);
        renderCatalog();
    }
}

// A chip click: off -> install, on -> remove, update -> update.
// Remove under the same per-id busy lock installs and updates take, so a
// remove can't race an in-flight download of that id (which would otherwise
// reinstall it afterwards), and a second click is ignored. Used by the `on`
// chip and the Installed list's Remove (catalog versions and local imports).
async function removeLocked(id) {
    if (cat.busy.has(id)) return;
    cat.busy.add(id);
    try { await removeDocsetUI(id); }
    finally { cat.busy.delete(id); renderCatalog(); }
}

async function onChip(id) {
    const row = cat.rows.find((r) => r.chips.some((c) => c.id === id));
    const chip = row?.chips.find((c) => c.id === id);
    if (!chip || cat.busy.has(id)) return;
    if (chip.state === 'on') {
        await removeLocked(id);
    } else {
        await installVersion(row, chip);
    }
}

// The row's "Update" button updates every version in that row that has one,
// one after another. Each queued version is re-checked against what's installed
// right before its turn: one removed (or already updated) while an earlier
// download ran is skipped, not reinstalled from the click-time snapshot.
const updatingDocs = new Set();
async function onUpdateDoc(doc) {
    const row = cat.rows.find((r) => r.doc === doc);
    if (!row || updatingDocs.has(doc)) return;
    updatingDocs.add(doc);
    try {
        const queued = row.chips.filter((c) => c.state === 'update').map((c) => c.id);
        for (const id of queued) {
            if (!cat.data || cat.busy.has(id)) continue;
            const now = catalogRows(cat.data, registry.docsets.map((d) => d.meta)).find((r) => r.doc === doc);
            const chip = now?.chips.find((c) => c.id === id);
            if (chip?.state === 'update') await installVersion(now, chip);
        }
    } finally { updatingDocs.delete(doc); }
}

// A chip shows the version, and — when clicking it would download (off or
// update) — the download size, muted. The accessible name carries both.
function chipHtml(row, c) {
    const label = `${row.name} ${c.version}`;
    const busy = cat.busy.has(c.id);
    const size = c.state === 'on' ? '' : fmtBytes(c.size);
    const aria = [label, c.state === 'update' ? 'update available' : '', size].filter(Boolean).join(', ');
    const title = c.state === 'off' ? `Add ${label}` : c.state === 'on' ? `Remove ${label}` : `Update ${label}`;
    return `<button class="ver-chip" type="button" data-act="chip" data-id="${escAttr(c.id)}"`
        + ` data-state="${c.state}" aria-pressed="${c.state !== 'off'}" aria-label="${escAttr(aria)}"`
        + ` title="${escAttr(title)}"${busy ? ' aria-disabled="true" aria-busy="true"' : ''}>`
        + `<span class="ver-num">${esc(c.version)}</span>`
        + `${size ? `<span class="ver-size">${esc(size)}</span>` : ''}`
        + `${c.state === 'update' ? '<span class="upd-dot" aria-hidden="true"></span>' : ''}</button>`;
}

function docRowHtml(r) {
    const hasUpdate = r.chips.some((c) => c.state === 'update');
    return `<li class="cat-row doc-row" data-doc="${escAttr(r.doc)}" style="--brand:${safeColor(r.color)}">
        <span class="cat-icon" aria-hidden="true">${esc(r.icon || r.name.slice(0, 1))}</span>
        <span class="cat-meta"><span class="cat-name">${esc(r.name)}</span>
            <span class="ver-chips" role="group" aria-label="${escAttr(r.name)} versions">${r.chips.map((c) => chipHtml(r, c)).join('')}</span></span>
        ${hasUpdate ? `<button class="cat-btn primary" type="button" data-act="update-doc" data-doc="${escAttr(r.doc)}">Update</button>` : ''}
    </li>`;
}

// The focused control's identity, so a re-render can put focus back on it.
function focusSelector(node) {
    if (!node?.dataset?.act) return null;
    const keys = ['act', 'id', 'doc', 'name'].filter((k) => node.dataset[k] != null);
    return keys.map((k) => `[data-${k}="${CSS.escape(node.dataset[k])}"]`).join('');
}

// Render the dialog body. Async only for the storage estimate; a newer render
// supersedes an older one still waiting on it.
let renderToken = 0;
async function renderCatalog() {
    if (!el.catalogBody) return;
    const token = ++renderToken;
    const est = await opfs.estimate();
    if (token !== renderToken) return;

    cat.rows = cat.data ? catalogRows(cat.data, registry.docsets.map((d) => d.meta)) : [];
    const chipState = new Map(cat.rows.flatMap((r) => r.chips.map((c) => [c.id, c.state])));

    let status = '';
    if (cat.unset) {
        status = `<p class="cat-empty" role="status">No docs catalog is set up yet. You can still add docs from local files.</p>`;
    } else if (cat.error) {
        status = `<div class="cat-error" role="alert"><span>Can't reach the docs catalog. Installed docs still work.</span>
            <button class="cat-btn" type="button" data-act="retry-catalog">Retry</button></div>`;
    } else if (cat.loading && !cat.data) {
        status = `<p class="cat-empty">Loading…</p>`;
    }

    // Installed docs with no one-click remove above: local imports, versions
    // dropped from the catalog, everything while it can't load, and versions
    // with an update (their chip updates, and updating needs the network and
    // room — removing must not). Up-to-date catalog versions are left out:
    // their `on` chip already removes them.
    const others = registry.docsets.filter((d) => chipState.get(d.id) !== 'on');
    const othersHtml = others.map((d) => `<li class="cat-row" style="--brand:${d.color}">
            <span class="cat-dot"></span>
            <span class="cat-meta"><span class="cat-name">${esc(d.label)}</span>
                <span class="cat-sub">${chipState.get(d.id) === 'update' ? 'Update available · ' : ''}${d.rows.length.toLocaleString()} symbols</span></span>
            <button class="cat-btn danger" type="button" data-act="remove" data-id="${escAttr(d.id)}" data-name="${escAttr(d.name)}"${cat.busy.has(d.id) ? ' disabled aria-busy="true"' : ''}>Remove</button>
        </li>`).join('');

    const usage = est && est.usage != null
        ? `<div class="cat-storage">Storage used: ${fmtBytes(est.usage)}${est.quota ? ` of ${fmtBytes(est.quota)}` : ''}</div>`
        : '';

    const focused = el.catalogBody.contains(document.activeElement) ? focusSelector(document.activeElement) : null;
    el.catalogBody.innerHTML = `
        <section class="cat-section">
            <h3>Docs</h3>
            ${status}
            <ul class="cat-list" id="catalog-list">${cat.rows.map(docRowHtml).join('')}</ul>
        </section>
        ${others.length ? `<section class="cat-section">
            <h3>Installed <span class="cat-count">${others.length}</span></h3>
            <ul class="cat-list">${othersHtml}</ul>
        </section>` : ''}
        <section class="cat-section">
            <h3>Add from local files</h3>
            <p class="cat-import-hint">Drop a zipped .docset onto the sidebar, or pick a file below.</p>
            <div class="cat-import">
                <button class="cat-import-btn" type="button" data-act="import-folder">
                    <span class="cat-import-icon">📁</span>
                    <span class="cat-import-label">Add folder…<span class="cat-import-sub">Pick an unpacked .docset directory</span></span>
                </button>
                <button class="cat-import-btn" type="button" data-act="import-zip">
                    <span class="cat-import-icon">📦</span>
                    <span class="cat-import-label">Add .zip file…<span class="cat-import-sub">Pick a zipped .docset archive</span></span>
                </button>
            </div>
        </section>
        <footer class="cat-foot">
            ${usage}
        </footer>`;
    if (focused) el.catalogBody.querySelector(focused)?.focus();
}

// The control that opened the dialog — focus returns here on close (a11y: a modal
// must not strand keyboard/AT focus on the now-hidden trigger's old position).
let lastFocused = null;

// Currently-visible, tab-reachable controls inside a container, in DOM order.
// offsetParent === null filters out anything display:none, so the trap only
// cycles what's actually shown.
function focusables(container) {
    if (!container) return [];
    const sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return [...container.querySelectorAll(sel)].filter((n) => {
        return n.offsetParent !== null;
    });
}

function openCatalog() {
    if (!el.catalog) return;
    lastFocused = document.activeElement;
    el.catalog.hidden = false;
    el.getDocsets?.setAttribute('aria-expanded', 'true');
    document.body.classList.add('modal-open');
    refreshCatalog();
    // Move focus into the dialog (the close button is always present, even before
    // the async body renders); fall back to the dialog card itself.
    const card = el.catalog.querySelector('.modal-card');
    (focusables(card)[0] || card)?.focus();
}
function closeCatalog() {
    if (!el.catalog) return;
    el.catalog.hidden = true;
    el.getDocsets?.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('modal-open');
    // Return focus to the trigger so keyboard/AT users land where they left off.
    if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
    lastFocused = null;
}

// Wire the catalog button + dialog (delegated clicks for the dynamic rows).
function wireCatalog() {
    el.getDocsets?.addEventListener('click', (e) => { e.stopPropagation(); openCatalog(); });
    if (!el.catalog) return;

    el.catalog.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) { closeCatalog(); return; }
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === 'remove') {
            // Busy (mid-download, mid-update or mid-removal): ignore, even if the
            // button was rendered before the lock was taken.
            if (cat.busy.has(btn.dataset.id)) return;
            // Two-click confirm, inline on the button (no native dialog).
            if (btn.dataset.confirm) { removeLocked(btn.dataset.id); }
            else {
                btn.dataset.confirm = '1'; btn.textContent = 'Confirm';
                setTimeout(() => { if (btn.isConnected) { delete btn.dataset.confirm; btn.textContent = 'Remove'; } }, 2500);
            }
        } else if (act === 'chip') {
            onChip(btn.dataset.id);
        } else if (act === 'update-doc') {
            onUpdateDoc(btn.dataset.doc);
        } else if (act === 'retry-catalog') {
            refreshCatalog();
        } else if (act === 'import-folder') {
            closeCatalog(); pickFolder();
        } else if (act === 'import-zip') {
            closeCatalog(); pickZipFile();
        }
    });
    // Escape closes the dialog.
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.catalog.hidden) closeCatalog(); });

    // Focus trap: keep Tab / Shift+Tab cycling within the dialog while it's open
    // (a11y modal contract — focus must not escape to the inert page behind it).
    el.catalog.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab' || el.catalog.hidden) return;
        const f = focusables(el.catalog.querySelector('.modal-card'));
        if (!f.length) { e.preventDefault(); return; }
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
}

// ------------------------------ Keyboard ------------------------------
function move(delta) {
    if (!current.length) return;
    selected = Math.max(0, Math.min(current.length - 1, selected + delta));
    applySelection();
}

// True while the user is typing in a text field, where "/" is just a character.
function typingInField() {
    const a = document.activeElement;
    return !!a && (a.isContentEditable || a.tagName === 'TEXTAREA'
        || (a.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'file', 'submit', 'reset'].includes(a.type)));
}

function onKey(e) {
    // "/" jumps to the all-docs search from anywhere but a text field.
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typingInField()) {
        e.preventDefault(); focusSearch(); return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); focusSearch(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter' && current[selected]) { applySelection(); }
    else if (e.key === 'Escape') {
        if (el.globalQ.value) {
            el.globalQ.value = ''; query('', 'global');
        } else if (el.q.value) {
            el.q.value = ''; query('', 'scoped');
        } else {
            (document.activeElement === el.q ? el.q : el.globalQ).blur();
        }
    }
}

function focusSearch() { el.globalQ.focus(); el.globalQ.select(); }

// ------------------------------ Theme ------------------------------
// Django's tri-state model: the user's *choice* (auto | light | dark) is what we
// persist; `data-theme` on <html> always holds the resolved concrete value, so
// the CSS tokens (styles.css) and the reader-frame bridge only deal in light|dark.
const THEME_GLYPH = { auto: '◐', light: '○', dark: '●' };
const themeChoice = () => localStorage.getItem('zeal-theme') || 'auto';

// Resolve the stored choice to a concrete light|dark on <html>, re-theme the open
// doc, and sync the toggle's glyph/label. Safe to call repeatedly (idempotent).
function applyTheme() {
    const choice = themeChoice();
    const dark = choice === 'dark' || (choice !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    // Re-theme the open doc via postMessage (no contentDocument reach-in — the
    // frame is sandboxed without same-origin). The inline bootstrap applies it.
    if (currentFrame) postTheme(currentFrame);
    const label = `Theme: ${choice === 'auto' ? 'auto (following system)' : choice}`;
    el.themeBtn.textContent = THEME_GLYPH[choice];
    el.themeBtn.title = label;
    el.themeBtn.setAttribute('aria-label', label);
}

// Cycle the choice on click. The order depends on the OS appearance so the first
// click always flips *away* from what auto currently shows (Django parity).
function cycleTheme() {
    const next = matchMedia('(prefers-color-scheme: dark)').matches
        ? { auto: 'light', light: 'dark', dark: 'auto' }
        : { auto: 'dark', dark: 'light', light: 'auto' };
    localStorage.setItem('zeal-theme', next[themeChoice()] || 'auto');
    applyTheme();
}

// ------------------------------ Text size ------------------------------
// Apply the saved size to the whole app. `zoom` on the document root scales the
// chrome and the reader frame's content together; 100% clears it. The same value
// is applied pre-paint by the inline bootstrap in index.html (no flash on load).
function applyFontScale() {
    const s = fontScale();
    document.documentElement.style.zoom = s === 1 ? '' : String(s);
}

// Reflect the saved size in the topbar control: caption percent + the active
// ramp step (radio semantics for the menu).
function syncFontUI() {
    const p = fontPercent();
    if (el.fontVal) el.fontVal.textContent = `${p}%`;
    for (const step of el.fontPop.querySelectorAll('.ramp-step')) {
        step.setAttribute('aria-checked', String(Number(step.dataset.size) === p));
    }
}

function setFontSize(percent) {
    if (!FONT_STEPS.includes(percent)) return;
    if (percent === 100) localStorage.removeItem(FONT_KEY);   // 100% is the default
    else localStorage.setItem(FONT_KEY, String(percent));
    applyFontScale();
    syncFontUI();
}

function openFontMenu() {
    el.fontPop.hidden = false;
    el.fontBtn.setAttribute('aria-expanded', 'true');
    (el.fontPop.querySelector('.ramp-step[aria-checked="true"]') ||
        el.fontPop.querySelector('.ramp-step'))?.focus();
    document.addEventListener('click', onFontDocClick, true);
}
function closeFontMenu(returnFocus) {
    if (el.fontPop.hidden) return;
    el.fontPop.hidden = true;
    el.fontBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onFontDocClick, true);
    if (returnFocus) el.fontBtn.focus();
}
function onFontDocClick(e) { if (!el.fontmenu.contains(e.target)) closeFontMenu(); }

// ------------------------------ Offline shell (M4) ------------------------------
// Register the service worker. It precaches the app shell (offline boot) and
// serves docset files from OPFS under /zeal-docset/ (the HttpServer analogue).
// Returns true if a controller is (or becomes) active — i.e. the OPFS/SW storage
// backend is usable; false on no-SW environments (then the app runs empty, with
// the limited-mode notice).
const UPDATED_FLAG = 'zeal-updated';

// After an update's reload (above), say so once. Each deploy that changes the app ships a
// new sw.js (deploy/build-site.mjs stamps a content hash into its cache version).
function announceUpdate() {
    let updated = false;
    try {
        updated = sessionStorage.getItem(UPDATED_FLAG) === '1';
        sessionStorage.removeItem(UPDATED_FLAG);
    } catch { /* no storage */ }
    if (updated) toast('Updated to the latest version.', 'ok');
}

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return false;
    try {
        // Record whether the page was already under SW control before we register.
        // If a new SW later fires clients.claim() (an UPDATE, not first install),
        // wasControlled will be true and we can safely reload to apply the new shell.
        const wasControlled = !!navigator.serviceWorker.controller;

        const reg = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });

        // Trigger an explicit update check every page load — the browser does this
        // automatically on register(), but being explicit avoids edge cases where
        // the browser skips the check (e.g. cached SW file).
        reg.update().catch(() => {});

        // When a new SW activates and calls clients.claim(), controllerchange fires.
        // If the page was already controlled, this is an UPDATE — reload once so the
        // new app shell takes effect. (On first install wasControlled is false, so
        // we skip the reload and fall through to the first-load wait below.)
        // The flag survives the reload, so the reloaded page can say why it reloaded.
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!wasControlled) return;
            try { sessionStorage.setItem(UPDATED_FLAG, '1'); } catch { /* no storage: reload silently */ }
            window.location.reload();
        });
        announceUpdate();

        // Ensure THIS page is controlled (first load: the SW activates with
        // clients.claim(), but the controller may attach a tick later).
        if (!navigator.serviceWorker.controller) {
            await new Promise((res) => {
                navigator.serviceWorker.addEventListener('controllerchange', res, { once: true });
                // Don't hang forever if claim already happened.
                if (navigator.serviceWorker.controller) res();
                setTimeout(res, 1500);
            });
        }
        const ready = await navigator.serviceWorker.ready;
        return Boolean(navigator.serviceWorker.controller) || Boolean(ready.active);
    } catch (e) {
        console.warn('[zeal] service worker registration failed:', e);
        return false;
    }
}

// ------------------------------ Boot ------------------------------
async function main() {
    // Pre-flight: the search core is sqlite-as-WASM, so without WebAssembly the
    // app cannot run at all. Fail with a clear "unsupported browser" screen rather
    // than crashing deep inside sqlite3InitModule (ROADMAP P1 failure UX).
    if (!supportsWebAssembly()) {
        showFatal(classifyBootError(new Error('WebAssembly unavailable'), { webAssembly: false }));
        return;
    }

    const sqlite3 = await sqlite3InitModule();
    sqlite = sqlite3;   // shared with the import path (docsetToDocDb)

    // Offline shell: register the SW and request durable storage. The app ships
    // no docs — whatever the user installed lives in OPFS (docsets/index.json +
    // one doc.docdb per docset). Docs left by older builds (a different layout)
    // are removed first, with a one-time notice.
    const swActive = await registerServiceWorker();
    let manifest = [];
    if (swActive && opfs.opfsSupported()) {
        const persisted = await opfs.requestPersistence();
        console.log('[zeal] persistent storage:', persisted);
        // Best effort: a failed cleanup must not stop boot. Old-layout entries it
        // couldn't remove are skipped below (they can't be opened anyway), and the
        // next boot tries again.
        let cleared = [];
        try { cleared = await opfs.clearLegacy(); }
        catch (e) { console.error('[zeal] clearing legacy docsets failed; continuing:', e); }
        if (cleared.length) {
            console.log('[zeal] cleared legacy docsets:', cleared);
            addBanner({
                title: 'Your installed docs were cleared by an update.',
                detail: 'Add them again from Browse docs.',
            }, 'warn');
        }
        manifest = (await opfs.listDocsets()).filter((m) => m.docdb);
        opfsBackend = true;                              // import is available
    } else {
        // No SW/OPFS (e.g. unsupported context, a private window, an insecure
        // origin, or a failed worker registration): there is nowhere to keep docs,
        // so the app runs empty — and says so, first-class (ROADMAP P1 failure UX).
        console.warn('[zeal] no service worker / OPFS — nothing can be installed.');
        const notice = degradedNotice({
            secureContext: typeof isSecureContext === 'undefined' ? true : isSecureContext,
            opfs: opfs.opfsSupported(),
            serviceWorker: swActive,
            swSupported: 'serviceWorker' in navigator,
        });
        if (notice) addBanner(notice, 'warn');
    }

    // Build the registry: opens each doc.docdb in sqlite-wasm (deserialized from
    // the bytes resolveUrl points at — OPFS via the SW), registers zealScore, and
    // reads each docset's full symbol set.
    registry = await createRegistry(sqlite3, scoreFunction, { manifest });

    // A docset that failed to open (corrupt docdb, a newer format, a read
    // error) was skipped so the rest still load — but the skip must be visible,
    // not a silent console.error. Surface it as a persistent banner.
    const loadNotice = loadErrorNotice(registry.loadErrors);
    if (loadNotice) addBanner(loadNotice, 'err');

    allRows = registry.allRows();
    const total = registry.totalSymbols;
    const nds = registry.docsets.length;
    el.dbstat.textContent = `${total.toLocaleString()} symbols · ${nds} docset${nds === 1 ? '' : 's'} · offline`;
    el.globalQ.placeholder = `Search ${total.toLocaleString()} symbols…`;
    el.globalQ.disabled = false;
    el.q.disabled = false;
    updatePanePlaceholder();

    buildRail();
    wireImport();
    wireCatalog();
    showHome();

    // Events
    let raf = 0;
    // Topbar: global search across all docsets.
    el.globalQ.addEventListener('input', () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => query(el.globalQ.value, 'global'));
    });
    // Pane: scoped to the selected docset (or all when none is selected).
    el.q.addEventListener('input', () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => query(el.q.value, 'scoped'));
    });
    el.searchBox.addEventListener('focusin', () => el.searchBox.classList.add('focused'));
    el.searchBox.addEventListener('focusout', () => el.searchBox.classList.remove('focused'));
    el.results.addEventListener('click', (e) => {
        const li = e.target.closest('.result');
        if (!li) return;
        selected = Number(li.dataset.i);
        applySelection();
    });
    el.docsetList.addEventListener('click', (e) => {
        const li = e.target.closest('.rail-item'); if (li) toggleFacet('docset', li.dataset.docset, li);
    });
    el.typeList.addEventListener('click', (e) => {
        const li = e.target.closest('.rail-item'); if (li) toggleFacet('type', li.dataset.type, li);
    });
    el.content.addEventListener('click', (e) => {
        const chip = e.target.closest('.chip');
        if (chip) { el.globalQ.value = chip.dataset.q; query(chip.dataset.q, 'global'); focusSearch(); }
        if (e.target.closest('[data-browse]')) { e.stopPropagation(); openCatalog(); }
    });
    el.themeBtn.addEventListener('click', cycleTheme);
    applyTheme();   // sync the toggle's glyph/label with the persisted choice
    // Track OS appearance live, but only while the choice is "auto" (Django parity).
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (themeChoice() === 'auto') applyTheme();
    });

    // Text-size control: a type-ramp popover next to the theme toggle. The zoom
    // itself is applied pre-paint by the index.html bootstrap; this re-applies it
    // (idempotent) and syncs the control's state.
    applyFontScale();
    syncFontUI();
    el.fontBtn.addEventListener('click', () => el.fontPop.hidden ? openFontMenu() : closeFontMenu());
    el.fontPop.addEventListener('click', (e) => {
        const step = e.target.closest('.ramp-step');
        if (step) setFontSize(Number(step.dataset.size));
    });
    el.fontmenu.addEventListener('keydown', (e) => {
        if (el.fontPop.hidden) return;
        // Keep these keys from reaching the global handler (Escape would otherwise
        // also clear the search box behind the open popover).
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFontMenu(true); return; }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault(); e.stopPropagation();
            const steps = [...el.fontPop.querySelectorAll('.ramp-step')];
            const i = steps.indexOf(document.activeElement);
            const next = Math.max(0, Math.min(steps.length - 1, (i < 0 ? 0 : i) + (e.key === 'ArrowRight' ? 1 : -1)));
            steps[next].focus();
            setFontSize(Number(steps[next].dataset.size));
        }
    });

    document.addEventListener('keydown', onKey);
    // Cross-frame bridge: cross-link clicks + readiness come from the sandboxed
    // reader frame via postMessage (the host can't reach into the frame's DOM).
    window.addEventListener('message', onFrameMessage);

    focusSearch();
}

main().catch((e) => {
    // A fatal boot error: classify it (no-WASM, out of storage, or generic) into
    // a titled screen with an actionable hint, rather than dumping a raw message.
    console.error(e);
    showFatal(classifyBootError(e, { webAssembly: supportsWebAssembly() }));
});
