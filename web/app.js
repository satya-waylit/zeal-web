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
import { renderWelcome } from './content.js';
import { createRegistry, stripDashEntry } from './registry.mjs';
import * as opfs from './opfs.mjs';
import { openPack, PACK_RELPATH } from './docpack.mjs';
import {
    supportsDirectoryPicker, collectFromPicker, collectFromInput, collectFromZip,
    collectFromFiles,
} from './import.mjs';
import { downloadDocsetFiles, untarGz } from './feeds.mjs';
import { TarixArchive, openTarixIndex } from './tarix.mjs';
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
let sqlite = null;         // the initialized sqlite-wasm module (set in main); the
                           // packed-docset content provider opens packs with it.
const SUGGESTIONS = ['echo', 'string', 'expire', 'table', 'subscribe', 'trap'];

// ── Packed-docset content provider (docpack.mjs) ───────────────────────────────
// FS-imported docsets are stored as ONE SQLite blob store (Contents/Resources/
// docs.sqlite) instead of thousands of OPFS files. The reader reads doc HTML/CSS
// on the MAIN thread (openDoc fetches + inlines into a srcdoc frame), and the
// main thread already has sqlite loaded — so packed docs are served straight from
// the pack here, no Service Worker round-trip and no per-file OPFS walk. Each
// docset's pack is opened once and cached (deserialize + prepared statements are
// paid once, not per page view). Seeded/bundled docsets are not packed and keep
// using the SW (fetchSw) path unchanged.
const packCache = new Map();   // docsetId -> openPack handle

async function getPack(ds) {
    let pack = packCache.get(ds.id);
    if (!pack) {
        const bytes = await opfs.readBytes(`docsets/${ds.id}/${PACK_RELPATH}`);
        pack = openPack(sqlite, bytes);
        packCache.set(ds.id, pack);
    }
    return pack;
}

// Read a bundle-relative file from a packed docset as UTF-8 text (null if absent).
async function readPackedText(ds, relPath) {
    const bytes = (await getPack(ds)).read(relPath);
    return bytes ? new TextDecoder().decode(bytes) : null;
}

// Tarix-backed docsets (via tarix.mjs): the
// Documents/ tree was never extracted — it is served on demand straight from the
// retained compressed archive. Each docset's TarixArchive is opened once (sqlite
// index deserialize + an OPFS File handle for random access) and cached, mirroring
// getPack. The archive file is read range-by-range (File.slice), so a big docset
// never loads its whole archive into memory.
const tarixCache = new Map();  // docsetId -> { archive, close }

async function getTarix(ds) {
    let t = tarixCache.get(ds.id);
    if (!t) {
        const indexBytes = await opfs.readBytes(`docsets/${ds.id}/${opfs.TARIX_INDEX}`);
        const file = await opfs.getFile(`docsets/${ds.id}/${opfs.TARIX_ARCHIVE}`);
        const index = openTarixIndex(sqlite, indexBytes);
        const archive = new TarixArchive({ index, source: file });
        t = { archive, close: index.close };
        tarixCache.set(ds.id, t);
    }
    return t;
}

// The bundle-relative Documents/ path for a row (the rel half of pathToUrl, minus
// any embedded #fragment) — what the pack is keyed by.
function docRelPath(ds, path) {
    const hash = path.indexOf('#');
    const realPath = hash >= 0 ? path.slice(0, hash) : path;
    // Drop Dash's <dash_entry_*> markers so the pack key is the real file path
    // (matches registry.pathToUrl).
    return `${ds.meta.documents}/${stripDashEntry(realPath)}`;
}

// ------------------------------ Search ------------------------------

// Update the pane search placeholder to reflect which docset is selected.
function updatePanePlaceholder() {
    if (!el.q) return;
    if (activeDocset) {
        const ds = registry?.docsets.find((d) => d.id === activeDocset);
        el.q.placeholder = ds ? `Search in ${ds.name}…` : 'Search in docset…';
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
        const scopeNote = scopedDs ? ` · ${esc(scopedDs.name)}` : '';
        el.meta.innerHTML = `<span>browsing ${current.length.toLocaleString()} symbol${current.length === 1 ? '' : 's'}${scopeNote}</span>`;
    }

    const frag = current.slice(0, 500).map((r, i) => {
        const ds = r.docset;
        const sg = sigil(r.type);
        return `<li class="result" id="opt-${i}" role="option" data-i="${i}" style="--brand:${ds.color}">
            ${sg.html}
            <span class="meta">
                <span class="name">${highlightName(r.name, lastQuery)}</span>
                <span class="sub"><b>${esc(r.type)}</b> · ${esc(ds.name)}</span>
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
// docset store (pack or SW) at read time and INLINE it — the build-time approach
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

// Read any bundle-relative file (Contents/Resources/Documents/...) from whichever
// backend this docset uses — the pack blob store (main thread) or the SW/OPFS.
async function readAssetBytes(ds, relPath) {
    if (ds.meta.tarix) { return (await getTarix(ds)).archive.read(relPath); }
    if (ds.meta.packed) { const b = (await getPack(ds)).read(relPath); return b || null; }
    const r = await fetchSw(registry._resolveUrl(ds.id, relPath));
    return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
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
    e.preventDefault(); var p=norm(href);
    if(p)parent.postMessage({source:'zeal-frame',kind:'navigate',path:p},'*');});
  addEventListener('DOMContentLoaded',function(){jump(); applyTheme();
    parent.postMessage({source:'zeal-frame',kind:'ready'},'*');});
})();`;
}

// Assemble the self-contained srcdoc document for a page: inline every same-bundle
// stylesheet (+ its @import/url deps), inline <img> sources, drop dead external
// scripts, prepend our data-URI fonts, and inject the bridge if the page lacks
// one. `row.path` is the Documents-relative page path (the pack/store key base is
// docRelPath); assets resolve relative to the page's directory.
async function assembleDoc(ds, row, html) {
    const pageRel = docRelPath(ds, row.path);        // Contents/Resources/Documents/<doc>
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
    const docRel = stripDashEntry(row.path.split('#')[0]);
    let frag = row.fragment || (row.path.includes('#') ? row.path.slice(row.path.indexOf('#') + 1) : '');
    frag = stripDashEntry(frag);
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

// Fetch a /zeal-docset/ URL, ensuring the Service Worker is actually controlling
// this page first (so the request is served from OPFS, never the network) and
// retrying once on a non-ok response to ride out the first-load control-settle
// window. Falls through to a plain fetch when there is no SW (dev-server mode).
async function fetchSw(url) {
    if ('serviceWorker' in navigator && !navigator.serviceWorker.controller) {
        await new Promise((res) => {
            navigator.serviceWorker.addEventListener('controllerchange', res, { once: true });
            setTimeout(res, 1000);
        });
    }
    let r = await fetch(url);
    if (!r.ok && url.includes('/zeal-docset/')) {
        await new Promise((res) => setTimeout(res, 80));
        r = await fetch(url);
    }
    return r;
}

function openDoc(row) {
    const ds = row.docset;
    currentDocsetId = ds.id;
    const token = ++openToken;
    // The "open raw in a new tab" link is a top-level navigation, so it must be
    // served by the Service Worker. Packed docsets live in a SQLite blob store the
    // SW doesn't read (the prototype serves packs on the main thread only), so the
    // link is omitted for them; the in-app reader below renders from the pack.
    const rawUrl = (ds.meta.packed || ds.meta.tarix) ? null : registry.pathToUrl(ds, row.path, row.fragment, null);
    el.content.innerHTML = `
        <div class="reader">
            <div class="reader-head">
                <span class="rh-dot" style="background:${ds.color}"></span>
                <span class="rh-ds">${esc(ds.name)}</span><span class="rh-sep">/</span>
                <span class="rh-type">${esc(row.type)}</span>
                <span class="rh-name">${esc(row.name)}</span>
                ${rawUrl ? `<a class="rh-open" href="${esc(rawUrl)}" target="_blank" rel="noopener" title="Open page in new tab">↗</a>` : ''}
            </div>
            <iframe class="reader-frame" title="${esc(row.name)}"
                    sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
        </div>`;
    const frame = el.content.querySelector('.reader-frame');
    currentFrame = frame;
    frame.addEventListener('load', () => { postTheme(frame); frame.classList.add('ready'); });
    document.body.classList.add('viewing');

    // Fetch the page through the SW (OPFS-backed) or the pack, inline ALL of its
    // same-bundle subresources (assembleDoc), pre-apply the theme, and hand the
    // self-contained doc to the sandboxed frame via srcdoc.
    const pageUrl = registry.pathToUrl(ds, row.path, row.fragment, theme());
    (async () => {
        try {
            // Packed docsets: read from the SQLite blob store on this thread.
            // Tarix docsets: read on demand from the retained archive (readAssetText
            // → getTarix). Others: fetch through the SW (OPFS-backed).
            const html = ds.meta.tarix
                ? await readAssetText(ds, docRelPath(ds, row.path))
                : ds.meta.packed
                    ? await readPackedText(ds, docRelPath(ds, row.path))
                    : await fetchSw(pageUrl).then((r) => r.text());
            if (token !== openToken) return; // a newer open superseded this one
            if (html == null) throw new Error('page not found in pack');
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
        openByPath(currentDocsetId, m.path);
    }
}

function openByPath(docsetId, path) {
    const row = registry.rowByPath(docsetId, path);
    if (!row) return;
    const idx = current.findIndex((r) => r.docset.id === docsetId && r.path === path);
    if (idx >= 0) { selected = idx; applySelection(); }
    else openDoc(row); // outside the current result set — just open it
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
            <span class="dot" aria-hidden="true"></span><span class="label">${esc(d.name)}</span>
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
// bundle, write it to OPFS via the documented import primitives (opfs.importDocset
// + opfs.writeFile for the manifest), register it in the live registry, then
// rebuild the rail and re-run the current query so it appears immediately.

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
async function importCollected(collected) {
    if (!collected) return;                      // user cancelled the OS picker
    const { meta, entries, stats } = collected;

    // Persist into OPFS as a single SQLite blob store (docpack.mjs) rather than
    // exploding the bundle into thousands of small OPFS files — one big write
    // instead of thousands of create+flush round-trips. `packed: true` is recorded
    // in the manifest so the reader serves this docset from the pack after reload.
    // The icon (if any) is a packable bundle file, so it travels inside the pack.
    meta.packed = true;
    toast(`Importing ${meta.name} — packing ${stats.files} files…`, 'info', true);
    await opfs.importDocsetPacked(sqlite, meta, entries);
    // Drop any previously-opened pack for this id (re-import replaces the bytes).
    packCache.get(meta.id)?.close();
    packCache.delete(meta.id);

    // Rewrite docsets/index.json to include the new docset (replace any same-id
    // entry so a re-import updates in place rather than duplicating).
    const list = (await opfs.listDocsets()).filter((m) => m.id !== meta.id);
    list.push(meta);
    await opfs.writeFile('docsets/index.json', JSON.stringify({ docsets: list }, null, 2));

    // Register live: open the just-written .dsidx from OPFS via the SW + merge in.
    await registry.addDocset(meta);

    // Refresh the in-memory views and the UI without a page reload.
    refreshDocsetViews();
    const kb = Math.max(1, Math.round(stats.bytes / 1024));
    toast(`Imported ${meta.name} — ${stats.files} files, ${kb.toLocaleString()} KB`, 'ok');
}

// Tarix install: open the downloaded archive + index, verify the index matches
// the archive, then store ONLY the metadata (the
// .dsidx the registry searches) plus the retained .tgz + index — the Documents/
// tree is served on demand (getTarix), never unpacked. Returns true on success;
// false if the index is unusable, so the caller falls back to a full extract.
// `tarix` is the { archiveBytes, indexBytes } payload from feeds.mjs.
async function installFromTarix(tarix, feedMeta, { ids, replaceId, feedRef, displayName }) {
    const { archiveBytes, indexBytes } = tarix;
    const index = openTarixIndex(sqlite, indexBytes);
    try {
        const archive = new TarixArchive({ index, source: new Blob([archiveBytes]) });
        if (!(await archive.verify())) return false;        // stale/mismatched → full extract

        // Pull just the metadata files out of the archive (no full extraction). The
        // paths are prefixed with the archive root dir so collectFromFiles locates
        // the bundle exactly as it would for a picked folder.
        const rootDir = (index.rootPrefix || '').replace(/\/+$/, '');
        const wanted = ['Contents/meta.json', 'Contents/Info.plist',
            'Contents/Resources/docSet.dsidx', 'icon.png', 'icon@2x.png'];
        const metaFiles = [];
        for (const rel of wanted) {
            const bytes = await archive.read(rel);
            if (bytes) metaFiles.push({ path: rootDir ? `${rootDir}/${rel}` : rel, getBytes: async () => bytes });
        }
        if (!metaFiles.some((f) => /docSet\.dsidx$/.test(f.path))) return false; // no index → can't search

        toast(`Installing ${displayName} (tarix)…`, 'info', true);
        const collected = await collectFromFiles(metaFiles, { existingIds: ids });
        if (replaceId) collected.meta.id = replaceId;
        collected.meta.feed_url = feedMeta.feed_url || feedRef;
        if (feedMeta.version) collected.meta.version = feedMeta.version;
        if (feedMeta.title) collected.meta.title = feedMeta.title;
        collected.meta.tarix = true;

        await opfs.importDocsetTarix(collected.meta, collected.entries, archiveBytes, indexBytes);
        tarixCache.get(collected.meta.id)?.close();
        tarixCache.delete(collected.meta.id);

        const list = (await opfs.listDocsets()).filter((m) => m.id !== collected.meta.id);
        list.push(collected.meta);
        await opfs.writeFile('docsets/index.json', JSON.stringify({ docsets: list }, null, 2));
        await registry.addDocset(collected.meta);
        refreshDocsetViews();
        toast(`Imported ${collected.meta.name} — tarix (${fmtBytes(archiveBytes.byteLength)} archive, no unpack)`, 'ok');
        return true;
    } finally {
        index.close();
    }
}

// Re-sync the in-memory views + chrome after any docset change (import, feed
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

// ------------------------------ Catalog + lifecycle (M5 §9.2) ------------------------------
// The acquisition gap the spike left open: download docsets from a feed (no local
// file needed) and manage installed ones (update / remove). The feed → archive →
// extract logic is feeds.mjs; the extracted files go through the SAME import
// pipeline (collectFromFiles → importCollected) as FS-import, so a downloaded
// docset and a folder-imported one are byte-identical on disk. CORS blocks feed
// hosts in the PWA, so downloads route through a user-configured proxy (Electron
// needs none); the proxy lives in localStorage and is editable in this dialog.

const PROXY_KEY = 'zeal-cors-proxy';
const getProxy = () => localStorage.getItem(PROXY_KEY) || '';
const setProxy = (v) => v ? localStorage.setItem(PROXY_KEY, v) : localStorage.removeItem(PROXY_KEY);

// The Electron bridge, when present (preload.js exposes window.zealNative). In the
// plain PWA this is undefined and the CORS-proxy path below is used instead.
const nativeBridge = () =>
    (typeof window !== 'undefined' && window.zealNative && window.zealNative.isElectron)
        ? window.zealNative : null;

// Adapt zealNative.fetchUrl (a CORS-free byte pipe through the main process) into
// the minimal Response-like that feeds.mjs's fetchImpl needs: ok/status, a
// headers.get for content-type/length, and text()/arrayBuffer(). No streaming
// body, so feeds.mjs takes its arrayBuffer fallback (one progress tick, fine for
// a desktop fetch). This is the ONE seam that differs from the PWA — everything
// downstream (extract → collectFromFiles → OPFS) is shared. (ROADMAP M7 wiring.)
function nativeFetchImpl(native) {
    return async (url) => {
        const r = await native.fetchUrl(url);
        const bytes = r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes || []);
        return {
            ok: r.ok,
            status: r.status,
            headers: {
                get: (h) => {
                    const k = String(h).toLowerCase();
                    if (k === 'content-type') return r.contentType || '';
                    if (k === 'content-length') return r.contentLength != null ? String(r.contentLength) : null;
                    return null;
                },
            },
            body: null,
            async text() { return new TextDecoder().decode(bytes); },
            async arrayBuffer() {
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            },
        };
    };
}

let _catalog = null;                 // cached catalog.json ({ docsets:[...] })
async function loadCatalog() {
    if (_catalog) return _catalog;
    try { _catalog = (await (await fetch('./catalog.json')).json()).docsets || []; }
    catch { _catalog = []; }
    return _catalog;
}

// Find an installed docset that came from this feed URL (so the catalog can show
// "Installed / Update" instead of "Install"). Installs stamp meta.feed_url.
const installedByFeed = (feed) => registry.docsets.find((d) => d.meta.feed_url === feed);

let acquiring = false;               // guards the catalog against concurrent ops

// Download + install a docset from a feed. `replaceId` (update path) keeps the
// existing id so the install replaces in place rather than creating a -2 copy.
async function acquireFromFeed(feedRef, { displayName = 'docset', replaceId = null } = {}) {
    if (acquiring) return;
    if (!opfsBackend) { toast('Installing needs the OPFS/Service-Worker backend (unavailable here).', 'err'); return; }
    acquiring = true;
    renderCatalog();                 // reflect the busy state (buttons disable)
    // In Electron, fetch through the native bridge (no CORS, no proxy); in the
    // PWA, use the browser fetch + any configured CORS proxy. Only the fetch
    // differs — the extract + OPFS install pipeline below is identical.
    const native = nativeBridge();
    const proxy = native ? '' : getProxy();
    const fetchImpl = native ? nativeFetchImpl(native) : fetch;
    try {
        const onProgress = (p) => {
            if (p.phase === 'feed') toast(`Fetching ${displayName} feed…`, 'info', true);
            else if (p.phase === 'download') {
                const mb = (n) => (n / 1048576).toFixed(1);
                toast(p.total ? `Downloading ${displayName} — ${mb(p.received)} / ${mb(p.total)} MB`
                              : `Downloading ${displayName} — ${mb(p.received)} MB`, 'info', true);
            } else if (p.phase === 'extract') toast(`Extracting ${displayName}…`, 'info', true);
        };
        const result = await downloadDocsetFiles(feedRef, { proxy, onProgress, fetchImpl });

        // The id set for collision resolution. For an update, exclude the id being
        // replaced so the same id is reused (pinned below).
        const ids = new Set(registry.docsets.map((d) => d.id));
        if (replaceId) ids.delete(replaceId);

        // Tarix path: verify the index against the archive and, if usable, install
        // the compressed bundle (documents served on demand). On any problem fall
        // through to a full extract of the archive we already downloaded — the
        // verify-or-full-extract fallback.
        if (result.tarix) {
            const ok = await installFromTarix(result.tarix, result.feedMeta,
                { ids, replaceId, feedRef, displayName });
            if (ok) return;
            toast(`${displayName}: tarix index unusable — extracting fully…`, 'info', true);
        }
        const files = result.files || await untarGz(result.tarix.archiveBytes);
        const feedMeta = result.feedMeta;

        // Reuse the FS-import collector for the full/packed path.
        const collected = await collectFromFiles(files, {
            existingIds: ids,
            onProgress: ({ done, total }) => toast(`Reading ${done}/${total} files…`, 'info', true),
        });
        if (replaceId) collected.meta.id = replaceId;

        // Stamp feed provenance so the docset can be updated later.
        collected.meta.feed_url = feedMeta.feed_url || feedRef;
        if (feedMeta.version) collected.meta.version = feedMeta.version;
        if (feedMeta.title) collected.meta.title = feedMeta.title;

        await importCollected(collected);          // writes OPFS + adds to registry live
    } catch (e) {
        console.error('[zeal] feed install failed:', e);
        if (isQuotaError(e)) {
            toast(`${displayName}: ${importErrorMessage(e)}`, 'err');
        } else {
            const hint = !native && !proxy && /Failed to fetch|HTTP 0|NetworkError|CORS/i.test(e.message || '')
                ? ' — feed hosts block cross-origin requests; set a CORS proxy in Settings.' : '';
            toast(`${displayName}: ${e.message || 'install failed'}${hint}`, 'err');
        }
    } finally {
        acquiring = false;
        renderCatalog();
    }
}

// Remove an installed docset (two-click confirm on the button itself — no native
// dialog). Deletes the OPFS subtree + manifest entry, drops the live registry +
// any cached pack, and re-syncs the UI.
async function removeDocsetUI(id, name) {
    if (acquiring) return;
    await opfs.removeDocset(id);
    packCache.get(id)?.close();
    packCache.delete(id);
    tarixCache.get(id)?.close();
    tarixCache.delete(id);
    registry.removeDocset(id);
    if (activeDocset === id) activeDocset = null;
    refreshDocsetViews();
    toast(`Removed ${name}.`, 'ok');
    renderCatalog();
}

function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0; let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

// Render the manage/catalog dialog body: installed docsets (update/remove), the
// browsable catalog (install), an add-by-URL field, storage usage, proxy setting.
async function renderCatalog() {
    if (!el.catalogBody) return;
    const cat = await loadCatalog();
    const busy = acquiring ? ' disabled' : '';

    const installed = registry.docsets.map((d) => {
        const ver = d.meta.version ? ` <span class="cat-ver">${esc(d.meta.version)}</span>` : '';
        const upd = d.meta.feed_url
            ? `<button class="cat-btn" data-act="update" data-feed="${esc(d.meta.feed_url)}" data-id="${esc(d.id)}" data-name="${esc(d.name)}"${busy}>Update</button>`
            : '';
        return `<li class="cat-row" style="--brand:${d.color}">
            <span class="cat-dot"></span>
            <span class="cat-meta"><span class="cat-name">${esc(d.name)}${ver}</span>
                <span class="cat-sub">${d.rows.length.toLocaleString()} symbols</span></span>
            ${upd}
            <button class="cat-btn danger" data-act="remove" data-id="${esc(d.id)}" data-name="${esc(d.name)}"${busy}>Remove</button>
        </li>`;
    }).join('') || `<li class="cat-empty">No docsets installed yet.</li>`;

    const available = cat.map((c) => {
        const here = installedByFeed(c.feed);
        const btn = here
            ? `<span class="cat-installed">✓ Installed</span>`
            : `<button class="cat-btn primary" data-act="install" data-feed="${esc(c.feed)}" data-name="${esc(c.title || c.name)}"${busy}>Install</button>`;
        return `<li class="cat-row" style="--brand:${c.color || 'var(--accent)'}">
            <span class="cat-dot"></span>
            <span class="cat-meta"><span class="cat-name">${esc(c.title || c.name)}</span>
                <span class="cat-sub">${esc(c.description || '')}</span></span>
            ${btn}
        </li>`;
    }).join('');

    const est = await opfs.estimate();
    const usage = est && est.usage != null
        ? `<div class="cat-storage">Storage used: ${fmtBytes(est.usage)}${est.quota ? ` of ${fmtBytes(est.quota)}` : ''}</div>`
        : '';

    const proxy = getProxy();
    el.catalogBody.innerHTML = `
        <section class="cat-section">
            <h3>Installed <span class="cat-count">${registry.docsets.length}</span></h3>
            <ul class="cat-list">${installed}</ul>
        </section>
        <section class="cat-section">
            <h3>Browse catalog</h3>
            <ul class="cat-list">${available}</ul>
            <div class="cat-url">
                <input id="catUrl" type="url" placeholder="…or paste a docset feed URL (.xml / .json)" spellcheck="false">
                <button class="cat-btn" data-act="add-url"${busy}>Add</button>
            </div>
        </section>
        <section class="cat-section">
            <h3>Add from local files</h3>
            <p class="cat-import-hint">Drop a zipped .docset onto the sidebar, or pick a file below.</p>
            <div class="cat-import">
                <button class="cat-import-btn" data-act="import-folder"${busy}>
                    <span class="cat-import-icon">📁</span>
                    <span class="cat-import-label">Add folder…<span class="cat-import-sub">Pick an unpacked .docset directory</span></span>
                </button>
                <button class="cat-import-btn" data-act="import-zip"${busy}>
                    <span class="cat-import-icon">📦</span>
                    <span class="cat-import-label">Add .zip file…<span class="cat-import-sub">Pick a zipped .docset archive</span></span>
                </button>
            </div>
        </section>
        <footer class="cat-foot">
            ${usage}
            ${nativeBridge()
                ? `<p class="cat-note">Running in the desktop app — feeds download directly, no proxy needed.</p>`
                : `<details class="cat-proxy"${proxy ? ' open' : ''}>
                <summary>Download settings (CORS proxy)</summary>
                <p>Docset feeds aren't served with cross-origin headers, so the web app
                   needs a CORS proxy to download them. (The Electron app needs none.)
                   Use a proxy you trust; <code>{url}</code> is replaced with the target.</p>
                <div class="cat-url">
                    <input id="catProxy" type="url" placeholder="https://your-proxy/?url={url}" value="${esc(proxy)}" spellcheck="false">
                </div>
            </details>`}
        </footer>`;
}

// The control that opened the dialog — focus returns here on close (a11y: a modal
// must not strand keyboard/AT focus on the now-hidden trigger's old position).
let lastFocused = null;

// Currently-visible, tab-reachable controls inside a container, in DOM order.
// offsetParent === null filters out anything display:none (e.g. the proxy input
// inside a collapsed <details>), so the trap only cycles what's actually shown.
function focusables(container) {
    if (!container) return [];
    // `summary` is focusable too (the proxy <details> toggle) — omitting it would
    // leave an unguarded tab exit just past the computed "last" element.
    const sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
    return [...container.querySelectorAll(sel)].filter((n) => {
        // Content inside a collapsed <details> isn't actually tabbable (the browser
        // skips it) even though it can report a non-null offsetParent — only the
        // <summary> is. Counting it would make a phantom "last" the trap never reaches.
        if (n.tagName !== 'SUMMARY' && n.closest('details:not([open])')) return false;
        return n.offsetParent !== null;
    });
}

function openCatalog() {
    if (!el.catalog) return;
    lastFocused = document.activeElement;
    el.catalog.hidden = false;
    document.body.classList.add('modal-open');
    renderCatalog();
    // Move focus into the dialog (the close button is always present, even before
    // the async body renders); fall back to the dialog card itself.
    const card = el.catalog.querySelector('.modal-card');
    (focusables(card)[0] || card)?.focus();
}
function closeCatalog() {
    if (!el.catalog) return;
    el.catalog.hidden = true;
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
        if (act === 'install') acquireFromFeed(btn.dataset.feed, { displayName: btn.dataset.name });
        else if (act === 'update') acquireFromFeed(btn.dataset.feed, { displayName: btn.dataset.name, replaceId: btn.dataset.id });
        else if (act === 'remove') {
            // Two-click confirm, inline on the button (no native dialog).
            if (btn.dataset.confirm) { removeDocsetUI(btn.dataset.id, btn.dataset.name); }
            else {
                btn.dataset.confirm = '1'; btn.textContent = 'Confirm';
                setTimeout(() => { if (btn.isConnected) { delete btn.dataset.confirm; btn.textContent = 'Remove'; } }, 2500);
            }
        } else if (act === 'add-url') {
            const url = el.catalog.querySelector('#catUrl')?.value.trim();
            if (url) acquireFromFeed(url, { displayName: 'docset' });
        } else if (act === 'import-folder') {
            closeCatalog(); pickFolder();
        } else if (act === 'import-zip') {
            closeCatalog(); pickZipFile();
        }
    });
    // Persist the proxy as it's edited.
    el.catalog.addEventListener('input', (e) => {
        if (e.target.id === 'catProxy') setProxy(e.target.value.trim());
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

function onKey(e) {
    if (e.key === '/' && document.activeElement !== el.q) {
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
// backend is usable; false on no-SW environments (then we fall back to the dev
// server so `python3 -m http.server` still works).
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
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (wasControlled) window.location.reload();
        });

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

// List a bundle's Documents/ files + assets from its .dsidx (self-discovering
// seed — no sidecar file lists needed). Deserializes the index into a throwaway
// in-memory DB, builds the ZDash view if needed (so `path` is queryable for both
// schemas), and returns bundle-relative paths under documents/, plus _doc.css.
function listBundleFiles(sqlite3, m, dsidxBytes) {
    const db = new sqlite3.oo1.DB();
    try {
        const p = sqlite3.wasm.allocFromTypedArray(dsidxBytes);
        db.checkRc(sqlite3.capi.sqlite3_deserialize(
            db.pointer, 'main', p, dsidxBytes.length, dsidxBytes.length,
            sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE | sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE));

        let hasSearchIndex = false;
        db.exec({
            sql: `SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name='searchIndex' COLLATE NOCASE`,
            callback: () => { hasSearchIndex = true; },
        });
        if (!hasSearchIndex) {
            // ZDash: create the same view registry.mjs uses so `path` is selectable.
            db.exec(`CREATE VIEW IF NOT EXISTS searchIndex AS
               SELECT ztokenname AS name, ztypename AS type, zpath AS path, zanchor AS fragment
               FROM ztoken
               INNER JOIN ztokenmetainformation ON ztoken.zmetainformation = ztokenmetainformation.z_pk
               INNER JOIN zfilepath ON ztokenmetainformation.zfile = zfilepath.z_pk
               INNER JOIN ztokentype ON ztoken.ztokentype = ztokentype.z_pk`);
        }

        const seen = new Set();
        db.exec({
            sql: 'SELECT DISTINCT path FROM searchIndex',
            rowMode: 'object',
            callback: (r) => {
                if (!r.path) return;
                // Strip any #fragment embedded in a Dash path.
                const hash = r.path.indexOf('#');
                const clean = hash >= 0 ? r.path.slice(0, hash) : r.path;
                seen.add(`${m.documents}/${clean}`);
            },
        });
        // The shared stylesheet every generated page references (../_doc.css).
        seen.add(`${m.documents}/_doc.css`);
        return [...seen];
    } finally {
        db.close();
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
    sqlite = sqlite3;   // shared with the packed-docset content provider (getPack)

    // M4 offline shell: register the SW, request durable storage, and seed OPFS
    // from the dev-server bundles on first run. Seeding is INDEX-FIRST: only the
    // small .dsidx indexes are copied up front (so search goes live immediately),
    // then the Documents/ HTML streams in afterward (deferDocSeed below) while
    // the SW falls back to the origin for any page opened in the meantime. No
    // reload: the SW (skipWaiting + clients.claim) controls this page before
    // registerServiceWorker() resolves, and un-seeded docs load via that fallback.
    const swActive = await registerServiceWorker();
    let registryOpts = {};
    let deferDocSeed = null;   // { manifest, fetchBytes } — run after the UI is up
    if (swActive && opfs.opfsSupported()) {
        const persisted = await opfs.requestPersistence();
        console.log('[zeal] persistent storage:', persisted);
        // Strict: a 404 must throw, not silently store the error page's bytes
        // (which would corrupt a .dsidx / doc in OPFS).
        const fetchBytes = async (url) => {
            const r = await fetch(url);
            if (!r.ok) throw new Error(`fetch ${url} → ${r.status}`);
            return new Uint8Array(await r.arrayBuffer());
        };
        let manifest;
        if (!(await opfs.isSeeded())) {
            console.log('[zeal] seeding docset indexes…');
            manifest = await (await fetch('./docsets/index.json')).json();
            await opfs.seedIndex(manifest, fetchBytes);   // small + fast: just .dsidx + meta
            console.log('[zeal] index seed complete; documents will stream in.');
        } else {
            manifest = { docsets: await opfs.listDocsets() };
        }
        // Discovery + serving come from OPFS via the SW (no network).
        opfsBackend = true;                              // FS-import is available
        registryOpts = { manifest: manifest.docsets };
        deferDocSeed = { manifest, fetchBytes };         // background-seed docs below
    } else {
        // No SW/OPFS (e.g. unsupported context, a private window, an insecure
        // origin, or a failed worker registration): fall back to the dev server so
        // the app still runs read-only against the built-in docsets — but say so,
        // first-class, instead of only a console.warn (ROADMAP P1 failure UX).
        console.warn('[zeal] no service worker / OPFS — using dev-server backend.');
        registryOpts = { useDevServer: true };
        const notice = degradedNotice({
            secureContext: typeof isSecureContext === 'undefined' ? true : isSecureContext,
            opfs: opfs.opfsSupported(),
            serviceWorker: swActive,
            swSupported: 'serviceWorker' in navigator,
        });
        if (notice) addBanner(notice, 'warn');
    }

    // Build the registry: opens each .dsidx in sqlite-wasm (deserialized from the
    // bytes resolveUrl points at — OPFS via SW, or the dev server), registers
    // zealScore, creates the ZDash view where needed, and reads each docset's
    // full symbol set. The storage backend is hidden behind the resolveUrl seam.
    registry = await createRegistry(sqlite3, scoreFunction, registryOpts);

    // A docset that failed to open (corrupt .dsidx, not a real bundle, a read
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
    el.content.innerHTML = renderWelcome(total, SUGGESTIONS, opfsBackend);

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

    // Now that search is live and the UI is interactive, stream the Documents/
    // HTML into OPFS in the background. Until a given page lands, the SW serves
    // it from the origin (sw.js fetchOriginDoc), so reading works throughout.
    // Resumable + idempotent (per-docset/-file markers), so this is safe to fire
    // and forget on every load.
    if (deferDocSeed && opfsBackend) {
        const { manifest, fetchBytes } = deferDocSeed;
        opfs.seedDocuments(manifest, fetchBytes,
            (m, dsidxBytes) => listBundleFiles(sqlite3, m, dsidxBytes))
            .then(() => console.log('[zeal] document seed complete (offline-ready).'))
            .catch((e) => console.warn('[zeal] background document seed:', e));
    }
}

main().catch((e) => {
    // A fatal boot error: classify it (no-WASM, out of storage, or generic) into
    // a titled screen with an actionable hint, rather than dumping a raw message.
    console.error(e);
    showFatal(classifyBootError(e, { webAssembly: supportsWebAssembly() }));
});
