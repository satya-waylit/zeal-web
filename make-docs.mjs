// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Generates a real HTML document corpus under web/docs/, one file per indexed
// symbol — the web analogue of a Dash docset's Documents/ folder. The browser
// loads these over HTTP into the reading-pane frame exactly as it would a real
// docset's pages. Content is hand-authored for showcase symbols, templated for
// the rest; the markup/structure mirrors a real reference page.

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const docsDir = join(here, 'web', 'docs');
rmSync(docsDir, { recursive: true, force: true });
mkdirSync(docsDir, { recursive: true });

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Single-pass syntax tinting (no chained replace -> no re-matching injected markup).
function code(src) {
    const re = /(\/\/[^\n]*|#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(const|let|var|function|return|new|for|of|if|else|class|public|auto|import|from|def|std|include)\b|\b(\d+)\b/g;
    let out = '', last = 0, m;
    const span = (c, t) => `<span class="${c}">${esc(t)}</span>`;
    while ((m = re.exec(src))) {
        out += esc(src.slice(last, m.index));
        out += m[1] ? span('tok-com', m[1]) : m[2] ? span('tok-str', m[2])
            : m[3] ? span('tok-kw', m[3]) : span('tok-num', m[4]);
        last = re.lastIndex;
    }
    return out + esc(src.slice(last));
}

// Docset identity (mirrors app.js).
const DOCSETS = [
    { id: 'js', name: 'JavaScript', color: '#c9a227', test: (r) => r.path.startsWith('js/') },
    { id: 'py', name: 'Python', color: '#3b72a6', test: (r) => r.path.startsWith('py/') },
    { id: 'cpp', name: 'C++', color: '#5e94ce', test: (r) => r.path.startsWith('cpp/') || r.name.startsWith('std::') },
    { id: 'qt', name: 'Qt', color: '#41a85f', test: (r) => r.name.startsWith('QString') || r.path.startsWith('qtcore') },
    { id: 'rust', name: 'Rust', color: '#d9622b', test: (r) => r.name.startsWith('str::') || r.path.startsWith('std/') },
    { id: 'node', name: 'Node.js', color: '#5b9b4e', test: () => true },
];
const docsetOf = (r) => DOCSETS.find((d) => d.test(r)) || DOCSETS[DOCSETS.length - 1];

const TYPE_SIG = {
    Method: ['M', 'method'], Function: ['ƒ', 'function'], Class: ['C', 'class'],
    Constant: ['K', 'constant'], Property: ['P', 'property'], Enum: ['E', 'enum'],
    Guide: ['¶', 'guide'], Macro: ['#', 'macro'], Namespace: ['N', 'namespace'],
};

// ---- Hand-authored showcase docs ----------------------------------------
const HERO = {
    'Array.prototype.map': {
        lead: 'The <strong>map()</strong> method creates a new array populated with the results of calling a provided function on every element in the calling array. The original array is left unchanged.',
        sig: 'array.map(callback, thisArg?)',
        params: [
            { name: 'callback', type: 'Function', desc: 'Called for each element. Receives <code>(element, index, array)</code> and returns the new value.' },
            { name: 'thisArg', type: 'any', desc: 'Optional value to use as <code>this</code> when executing <code>callback</code>.' },
        ],
        returns: 'A new array with each element being the result of <code>callback</code>.',
        examples: [`const nums = [1, 2, 3, 4];\nconst squares = nums.map((n) => n * n);\n// squares -> [1, 4, 9, 16]`,
            `// map preserves index\n["a", "b", "c"].map((c, i) => i + ":" + c);\n// -> ["0:a", "1:b", "2:c"]`],
    },
    'Array.prototype.filter': {
        lead: 'The <strong>filter()</strong> method creates a shallow copy of a portion of a given array, containing only the elements for which the provided callback returns a truthy value.',
        sig: 'array.filter(callback, thisArg?)',
        params: [
            { name: 'callback', type: 'Function', desc: 'Predicate run on each element. Keep the element when it returns <code>true</code>.' },
            { name: 'thisArg', type: 'any', desc: 'Optional <code>this</code> binding for <code>callback</code>.' },
        ],
        returns: 'A new array with the elements that passed the test. Empty if none pass.',
        examples: [`const words = ["spray", "limit", "elite", "exuberant"];\nconst long = words.filter((w) => w.length > 5);\n// long -> ["exuberant"]`],
    },
    'String.prototype.trim': {
        lead: 'The <strong>trim()</strong> method removes whitespace from both ends of a string and returns a new string. The original string is not modified.',
        sig: 'string.trim()',
        params: [],
        returns: 'A new string with leading and trailing whitespace removed.',
        examples: [`const raw = "   hello world   ";\nconsole.log(raw.trim());\n// "hello world"`],
    },
    'QString::toLower': {
        lead: 'Returns a lowercase copy of the string. The case conversion uses the Unicode default case-folding rules, independent of the current locale.',
        sig: 'QString QString::toLower() const',
        params: [],
        returns: 'A new <code>QString</code> with every character converted to lowercase.',
        examples: [`QString s = "Hello, Qt";\nQString lower = s.toLower();\n// lower == "hello, qt"`],
    },
    'os.path.join': {
        lead: 'Join one or more path segments intelligently. The return value is the concatenation of <code>path</code> and each member of <code>*paths</code>, with exactly one separator following each non-empty part.',
        sig: 'os.path.join(path, *paths)',
        params: [
            { name: 'path', type: 'str | PathLike', desc: 'The leading path segment.' },
            { name: '*paths', type: 'str | PathLike', desc: 'Additional segments appended in order.' },
        ],
        returns: 'A single joined path string.',
        examples: [`import os\nos.path.join("usr", "local", "bin")\n# "usr/local/bin"`],
    },
    'std::vector': {
        lead: '<strong>std::vector</strong> is a sequence container that encapsulates dynamic, contiguous arrays. Storage is handled automatically, expanding as needed. Elements can be accessed in constant time by index.',
        sig: 'template<class T, class Allocator> class vector;',
        params: [],
        returns: '',
        examples: [`#include <vector>\nstd::vector<int> v = {1, 2, 3};\nv.push_back(4);\n// v.size() == 4, v[3] == 4`],
    },
};

function templated(row) {
    const callable = row.type === 'Method' || row.type === 'Function';
    const leaf = row.name.split(/[.:]+/).pop();
    const owner = row.name.slice(0, row.name.length - leaf.length).replace(/[.:]+$/, '');
    return {
        lead: callable
            ? `<strong>${esc(leaf)}</strong> is a ${row.type.toLowerCase()} on <code>${esc(owner || row.name)}</code>. It performs the <code>${esc(leaf)}</code> operation and returns its result.`
            : `<strong>${esc(row.name)}</strong> is a ${row.type.toLowerCase()} provided by the ${docsetOf(row).name} docset.`,
        sig: callable ? `${owner ? owner + '.' : ''}${leaf}(value, options?)` : row.name,
        params: callable ? [
            { name: 'value', type: 'any', desc: `The primary input passed to <code>${esc(leaf)}</code>.` },
            { name: 'options', type: 'object', desc: 'Optional settings that adjust the behavior.' },
        ] : [],
        returns: callable ? 'The result of the operation.' : '',
        examples: [callable ? `${owner || 'api'}.${leaf}(input);` : `// reference: ${row.name}`],
    };
}

// ---- Page template -------------------------------------------------------
function paramsTable(rows) {
    if (!rows.length) return '';
    return `<h2 id="parameters">Parameters</h2><table class="params">${rows.map((p) =>
        `<tr><td class="pname">${esc(p.name)}</td><td class="ptype">${esc(p.type)}</td><td class="pdesc">${p.desc}</td></tr>`).join('')}</table>`;
}

function seeAlso(row, all) {
    const seg = row.path.split('/')[0];
    const sibs = all.filter((r) => r.path !== row.path && r.path.split('/')[0] === seg).slice(0, 5);
    if (!sibs.length) return '';
    return `<h2 id="see-also">See also</h2><ul class="seealso">${sibs.map((s) =>
        `<li><a data-path="${esc(s.path)}" href="/docs/${esc(s.path)}"><code>${esc(s.name)}</code><span>${esc(s.type)}</span></a></li>`).join('')}</ul>`;
}

function page(row, all) {
    const d = HERO[row.name] || templated(row);
    const ds = docsetOf(row);
    const [glyph, sv] = TYPE_SIG[row.type] || ['?', 'default'];
    const examples = d.examples.map((ex) => `<pre><code>${code(ex)}</code></pre>`).join('');
    return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(row.name)}</title>
<script>(()=>{const t=new URLSearchParams(location.search).get('theme');if(t)document.documentElement.dataset.theme=t})();</script>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/docs/_doc.css">
</head>
<body>
<article class="ref" style="--brand:${ds.color}">
  <div class="ref-kind"><span class="ref-sigil" style="--sig:var(--t-${sv})">${glyph}</span><span class="dot"></span>${esc(ds.name)} &middot; ${esc(row.type)}</div>
  <h1>${esc(row.name)}</h1>
  <p class="lead">${d.lead}</p>
  <h2 id="syntax">Syntax</h2>
  <pre class="sig"><code>${code(d.sig)}</code></pre>
  ${paramsTable(d.params)}
  ${d.returns ? `<h2 id="returns">Returns</h2><p>${d.returns}</p>` : ''}
  <h2 id="examples">Example${d.examples.length > 1 ? 's' : ''}</h2>
  ${examples}
  ${seeAlso(row, all)}
  <footer class="ref-foot">${esc(row.path)}</footer>
</article>
</body>
</html>`;
}

// ---- Stylesheet ----------------------------------------------------------
const CSS = `/* Generated docset page styles. Theme set via [data-theme] by the host. */
:root{
  --font-sans:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",Ubuntu,Cantarell,"Helvetica Neue",Arial,sans-serif;--font-mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Noto Sans Mono","Liberation Mono","Roboto Mono",monospace;
  --bg:#fcfcfd;--panel:#fff;--sunken:#fafafc;--line:#e7e9ee;--line-2:#d8dbe2;
  --ink:#1a1b23;--ink-2:#585d6b;--ink-3:#8b909c;
  --t-method:#6e56cf;--t-function:#2e7dd1;--t-class:#b8860b;--t-constant:#0f9b8e;
  --t-property:#3a8a4e;--t-enum:#c44d8b;--t-guide:#6b7280;--t-macro:#c8642b;--t-namespace:#4f7fa8;--t-default:#8b909c;
}
html[data-theme="dark"]{
  --bg:#0d0e12;--panel:#101117;--sunken:#0f1015;--line:#22242d;--line-2:#2c2f3a;
  --ink:#e8eaf0;--ink-2:#9aa0ad;--ink-3:#686e7b;
  --t-method:#9a86ff;--t-function:#5aa6f0;--t-class:#e0b341;--t-constant:#34c7b6;
  --t-property:#5cb874;--t-enum:#ec7bb5;--t-guide:#9aa0ad;--t-macro:#ef9355;--t-namespace:#7eaad2;
}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg)}
body{font-family:var(--font-sans);color:var(--ink);-webkit-font-smoothing:antialiased;font-size:14px}
.ref{max-width:720px;margin:0 auto;padding:36px 48px 96px}
.ref-kind{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--ink-2);margin-bottom:14px;font-family:var(--font-mono)}
.ref-kind .dot{width:8px;height:8px;border-radius:2px;background:var(--brand,var(--ink-3))}
.ref-sigil{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:5px;font-family:var(--font-mono);font-weight:600;font-size:11px;color:var(--sig,var(--t-default));background:color-mix(in srgb,var(--sig,var(--t-default)) 14%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--sig,var(--t-default)) 28%,transparent)}
h1{font-family:var(--font-mono);font-weight:600;font-size:25px;letter-spacing:-0.025em;line-height:1.2;margin:0 0 18px;word-break:break-word}
.lead{font-size:15px;line-height:1.65;color:var(--ink-2)}
.lead strong,p strong{color:var(--ink);font-weight:600}
h2{font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--ink-3);margin:34px 0 12px;padding-bottom:7px;border-bottom:1px solid var(--line)}
p{line-height:1.65;color:var(--ink-2);margin:0 0 14px}
code{font-family:var(--font-mono);font-size:0.86em;background:var(--sunken);border:1px solid var(--line);padding:1px 5px;border-radius:5px;color:var(--ink)}
pre{font-family:var(--font-mono);font-size:12.5px;line-height:1.6;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px 18px;overflow-x:auto;margin:0 0 16px}
pre code{background:none;border:0;padding:0}
pre.sig{border-left:3px solid var(--brand,var(--t-method));font-size:14px}
.tok-kw{color:var(--t-method)}.tok-fn{color:var(--t-function)}.tok-str{color:var(--t-property)}.tok-com{color:var(--ink-3);font-style:italic}.tok-num{color:var(--t-macro)}
.params{width:100%;border-collapse:collapse;margin:0 0 16px}
.params td{padding:9px 12px 9px 0;vertical-align:top;border-bottom:1px solid var(--line);font-size:13px}
.params tr:last-child td{border-bottom:0}
.pname{font-family:var(--font-mono);color:var(--ink);white-space:nowrap;font-size:12.5px}
.ptype{font-family:var(--font-mono);color:var(--t-function);font-size:11.5px;white-space:nowrap;padding-right:16px}
.pdesc{color:var(--ink-2);line-height:1.55;width:100%}
.seealso{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px}
.seealso a{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;border:1px solid var(--line);border-radius:8px;text-decoration:none;color:var(--ink);background:var(--panel);transition:border-color .12s}
.seealso a:hover{border-color:var(--brand,var(--t-method))}
.seealso code{background:none;border:0;padding:0;font-size:12.5px}
.seealso span{font-size:11px;color:var(--ink-3)}
.ref-foot{margin-top:40px;padding-top:16px;border-top:1px solid var(--line);font-family:var(--font-mono);font-size:11px;color:var(--ink-3)}
@media(max-width:680px){.ref{padding:28px 22px 72px}}
`;
writeFileSync(join(docsDir, '_doc.css'), CSS);

// ---- Generate ------------------------------------------------------------
const db = new DatabaseSync(join(here, 'docset.dsidx'), { readOnly: true });
const all = db.prepare('SELECT name, type, path FROM searchIndex').all();
db.close();

let n = 0;
for (const row of all) {
    const full = join(docsDir, row.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, page(row, all));
    n++;
}
console.log(`Generated ${n} HTML pages + _doc.css under web/docs/`);
