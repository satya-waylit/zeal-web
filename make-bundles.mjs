// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Builds the e2e test docsets: three REAL Dash docset bundles, generated
// deterministically, then converted to docdb files by the app's own
// docset-convert.mjs (under node, with sqlite-wasm). Output:
//
//   web/tests/fixtures/docdb/<id>.docdb     one file per docset
//   web/tests/fixtures/docdb/index.json     their manifest entries
//
// The app ships no docs; specs install these into OPFS (helpers.mjs
// installFixtures). Each bundle is a self-contained `<Name>.docset` with its own
// SQLite index and HTML Documents/ tree, exactly like a third-party docset
// shipped by the Dash feed, so both index schemas go through conversion:
//
//   Bash  (Dash schema)  — searchIndex(id,name,type,path,fragment) table
//   Lua   (Dash schema)  — same
//   Redis (ZDash schema) — normalized Core Data tables (ztoken/.../ztokentype),
//                          NO searchIndex table; docset-convert builds the
//                          `searchIndex` VIEW over them.
//
// Bundle layout (real Dash; built in a temp dir, then converted):
//   <tmp>/<Name>.docset/Contents/
//     meta.json                  display name, brand color, icon, schema, paths
//     Resources/
//       docSet.dsidx             SQLite index (node:sqlite, written here)
//       Documents/               themed HTML referenced by searchIndex.path
//
// meta.json shape:
//   {
//     "id":       "bash",                       // stable docset id
//     "name":     "Bash",                       // display name (rail + reader)
//     "color":    "#4eaa25",                    // brand hue (identity dot/edge)
//     "icon":     "B",                          // 1-char glyph for the rail dot
//     "schema":   "dash" | "zdash",             // index schema
//     "bundle":   "Bash.docset",                // bundle dir
//     "index":    "Contents/Resources/docSet.dsidx",      // rel to bundle
//     "documents":"Contents/Resources/Documents"          // rel to bundle
//   }

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { docsetToDocDb } from './web/docset-convert.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'zeal-bundles-'));
const out = join(here, 'web', 'tests', 'fixtures', 'docdb');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Single-pass syntax tinting (lifted from make-docs.mjs so generated pages match
// the spike's look). No chained replace -> no re-matching of injected markup.
function code(src) {
    const re = /(--\[\[[\s\S]*?\]\]|--[^\n]*|\/\/[^\n]*|#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(local|function|return|end|then|do|for|in|if|else|elseif|while|nil|true|false|and|or|not|export|set|echo|read|case|esac|fi)\b|\b(\d+)\b/g;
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

const TYPE_SIG = {
    Method: ['M', 'method'], Function: ['ƒ', 'function'], Class: ['C', 'class'],
    Constant: ['K', 'constant'], Property: ['P', 'property'], Enum: ['E', 'enum'],
    Guide: ['¶', 'guide'], Macro: ['#', 'macro'], Namespace: ['N', 'namespace'],
    Builtin: ['B', 'function'], Command: ['$', 'macro'], Variable: ['V', 'property'],
};

// ---- Frame bootstrap -----------------------------------------------------
// Injected inline (no external file) into every generated page so a SANDBOXED
// iframe (allow-scripts, NO allow-same-origin in production) can still:
//   1. apply the host theme before first paint, from the ?theme= query param;
//   2. accept live theme changes from the host via postMessage (no reload);
//   3. forward cross-link clicks (a[data-path]) to the host, which can no
//      longer reach into the frame's DOM.
// The contract is documented in web/registry.mjs (FRAME_BRIDGE) and below.
const BOOTSTRAP = `(function(){
  // (1) pre-paint theme from ?theme= — runs in <head>, before body renders.
  var t = new URLSearchParams(location.search).get('theme');
  if (t) document.documentElement.dataset.theme = t;
  // (2) live theme via postMessage: { source:'zeal', kind:'theme', theme:'dark' }
  addEventListener('message', function(e){
    var m = e.data;
    if (m && m.source === 'zeal' && m.kind === 'theme' && m.theme) {
      document.documentElement.dataset.theme = m.theme;
    }
  });
  // (3) forward in-content cross-links to the host. With the frame sandboxed
  // (no same-origin) the host cannot add this listener itself.
  addEventListener('click', function(e){
    var a = e.target.closest && e.target.closest('a[data-path]');
    if (!a) return;
    e.preventDefault();
    parent.postMessage({ source:'zeal-frame', kind:'navigate', path:a.getAttribute('data-path') }, '*');
  });
  // Announce readiness so the host can (re)send the current theme if needed.
  addEventListener('DOMContentLoaded', function(){
    parent.postMessage({ source:'zeal-frame', kind:'ready' }, '*');
  });
})();`;

// ---- Page template -------------------------------------------------------
function paramsTable(rows) {
    if (!rows || !rows.length) return '';
    return `<h2 id="parameters">Parameters</h2><table class="params">${rows.map((p) =>
        `<tr><td class="pname">${esc(p.name)}</td><td class="ptype">${esc(p.type)}</td><td class="pdesc">${p.desc}</td></tr>`).join('')}</table>`;
}

function seeAlso(sym, siblings) {
    if (!siblings.length) return '';
    return `<h2 id="see-also">See also</h2><ul class="seealso">${siblings.map((s) =>
        `<li><a data-path="${esc(s.path)}" href="./${esc(s.path)}"><code>${esc(s.name)}</code><span>${esc(s.type)}</span></a></li>`).join('')}</ul>`;
}

function page(ds, sym, siblings) {
    const [glyph, sv] = TYPE_SIG[sym.type] || ['?', 'default'];
    const examples = sym.examples.map((ex) => `<pre><code>${code(ex)}</code></pre>`).join('');
    return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(sym.name)} — ${esc(ds.name)}</title>
<script>${BOOTSTRAP}</script>
<link rel="stylesheet" href="../_doc.css">
</head>
<body>
<article class="ref" style="--brand:${ds.color}">
  <div class="ref-kind"><span class="ref-sigil" style="--sig:var(--t-${sv})">${glyph}</span><span class="dot"></span>${esc(ds.name)} &middot; ${esc(sym.type)}</div>
  <h1 id="${esc(sym.anchor || 'top')}">${esc(sym.name)}</h1>
  <p class="lead">${sym.lead}</p>
  <h2 id="syntax">Syntax</h2>
  <pre class="sig"><code>${code(sym.sig)}</code></pre>
  ${paramsTable(sym.params)}
  ${sym.returns ? `<h2 id="returns">Returns</h2><p>${sym.returns}</p>` : ''}
  <h2 id="examples">Example${sym.examples.length > 1 ? 's' : ''}</h2>
  ${examples}
  ${seeAlso(sym, siblings)}
  <footer class="ref-foot">${esc(ds.name)} &middot; ${esc(sym.path)}${sym.fragment ? '#' + esc(sym.fragment) : ''}</footer>
</article>
</body>
</html>`;
}

// Per-bundle stylesheet (same design tokens as make-docs.mjs's _doc.css).
const DOC_CSS = `/* Generated docset page styles. Theme set via [data-theme] (pre-paint + postMessage). */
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
h2{font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:var(--ink-3);margin:34px 0 12px;padding-bottom:7px;border-bottom:1px solid var(--line);scroll-margin-top:16px}
h1{scroll-margin-top:16px}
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

// ---- Symbol corpora ------------------------------------------------------
// Each symbol: { name, type, path, fragment?, lead, sig, params?, returns?,
// examples[], anchor? }. `path` is relative to the bundle's Documents/. Some
// rows carry a `fragment` so the fragment (#anchor) path is exercised; some
// reference shared pages (multiple symbols in one HTML file via anchors).
// Cross-links live in the same `seg` (top path segment) -> See-also section.

function L(lead, sig, examples, params, returns) {
    return { lead, sig, examples, params: params || [], returns: returns || '' };
}

const BASH = {
    meta: { id: 'bash', name: 'Bash', color: '#4eaa25', icon: 'B', schema: 'dash' },
    symbols: [
        { name: 'echo', type: 'Builtin', path: 'builtins/echo.html',
          ...L('Write arguments to standard output, separated by spaces and followed by a newline. With <code>-n</code> the trailing newline is suppressed; <code>-e</code> enables interpretation of backslash escapes.',
            'echo [-neE] [arg ...]',
            [`echo "hello, world"\necho -n "no newline"\necho -e "tab\\there"`],
            [{ name: '-n', type: 'flag', desc: 'Do not append a trailing newline.' },
             { name: '-e', type: 'flag', desc: 'Enable interpretation of backslash escapes.' }],
            'Always returns 0 unless a write error occurs.') },
        { name: 'printf', type: 'Builtin', path: 'builtins/printf.html',
          ...L('Format and print <code>arguments</code> under control of <code>format</code>, a C <code>printf</code>-style string. Unlike <code>echo</code>, behaviour is portable across shells.',
            'printf [-v var] format [arguments]',
            [`printf '%s=%d\\n' count 42\nprintf '%-10s|%5.2f\\n' name 3.14159`],
            [{ name: '-v var', type: 'option', desc: 'Assign output to shell variable <code>var</code> instead of printing.' }],
            'Zero on success, non-zero on a format or write error.') },
        { name: 'read', type: 'Builtin', path: 'builtins/read.html',
          ...L('Read one line from standard input (or a file descriptor) and split it into fields assigned to the given names, honouring <code>IFS</code>.',
            'read [-rs] [-p prompt] [-a array] [name ...]',
            [`read -p "Name: " name\nread -r line < file.txt\nread -a parts <<< "a b c"`],
            [{ name: '-r', type: 'flag', desc: 'Raw mode: do not treat backslash as an escape.' },
             { name: '-p prompt', type: 'option', desc: 'Print <code>prompt</code> before reading.' }],
            'Zero unless EOF is reached or the read times out.') },
        { name: 'declare', type: 'Builtin', path: 'builtins/declare.html',
          ...L('Declare variables and give them attributes (integer, array, readonly, exported). With no names, display all variables and their values.',
            'declare [-aAfFgilrtux] [-p] [name[=value] ...]',
            [`declare -i n=10        # integer\ndeclare -A map          # associative array\ndeclare -r CONST=42     # readonly`],
            [{ name: '-A', type: 'flag', desc: 'Declare an associative array.' },
             { name: '-i', type: 'flag', desc: 'Treat the variable as an integer.' },
             { name: '-r', type: 'flag', desc: 'Make the variable readonly.' }]) },
        { name: 'getopts', type: 'Builtin', path: 'builtins/getopts.html',
          ...L('Parse positional parameters as options. Used in a loop to walk a short-option string; sets <code>OPTARG</code> and <code>OPTIND</code> as it goes.',
            'getopts optstring name [arg ...]',
            [`while getopts "vf:" opt; do\n  case $opt in\n    v) verbose=1 ;;\n    f) file=$OPTARG ;;\n  esac\ndone`]) },
        { name: 'trap', type: 'Builtin', path: 'builtins/trap.html',
          ...L('Run <code>command</code> when the shell receives one of the listed signals or pseudo-signals (<code>EXIT</code>, <code>ERR</code>, <code>DEBUG</code>).',
            'trap [-lp] [command] [signal ...]',
            [`trap 'rm -f "$tmp"' EXIT\ntrap 'echo interrupted; exit 1' INT TERM`]) },
        // Shared "Parameter Expansion" guide page, multiple anchored symbols ->
        // exercises the `fragment` path + a multi-symbol HTML file.
        { name: 'Parameter Expansion', type: 'Guide', path: 'syntax/expansion.html',
          ...L('The shell performs expansion on words: <code>${var}</code>, defaults, substring, replacement and case modification all happen before the command runs.',
            '${parameter}  ${parameter:-word}  ${parameter/pat/rep}',
            [`name="\${USER:-anonymous}"\nbase="\${path##*/}"     # basename\nupper="\${text^^}"      # uppercase`]) },
        { name: '${parameter:-word}', type: 'Macro', path: 'syntax/expansion.html', fragment: 'default', anchor: 'default',
          ...L('Use Default Values. If <code>parameter</code> is unset or null, the expansion of <code>word</code> is substituted; otherwise the value of <code>parameter</code> is used.',
            '${parameter:-word}',
            [`echo "\${EDITOR:-vi}"   # vi if EDITOR unset`]) },
        { name: '${parameter/pat/rep}', type: 'Macro', path: 'syntax/expansion.html', fragment: 'replace', anchor: 'replace',
          ...L('Pattern Substitution. The longest match of <code>pat</code> against the value of <code>parameter</code> is replaced with <code>rep</code> (first match; use <code>//</code> for all).',
            '${parameter/pat/rep}  ${parameter//pat/rep}',
            [`p="a-b-c"; echo "\${p//-/_}"   # a_b_c`]) },
        { name: 'PS1', type: 'Variable', path: 'variables/ps1.html',
          ...L('The primary prompt string, expanded and printed before each interactive command. Supports backslash escapes such as <code>\\u</code>, <code>\\h</code>, <code>\\w</code>.',
            'PS1="\\u@\\h:\\w\\$ "',
            [`PS1='\\[\\e[32m\\]\\u@\\h\\[\\e[0m\\]:\\w\\$ '`]) },
        { name: 'IFS', type: 'Variable', path: 'variables/ifs.html',
          ...L('Internal Field Separator: the set of characters used for word splitting after expansion and to split lines into fields by <code>read</code>. Defaults to space, tab, newline.',
            "IFS=$'\\n'",
            [`IFS=',' read -ra cols <<< "a,b,c"\necho "\${cols[1]}"   # b`]) },
        { name: 'BASH_VERSION', type: 'Variable', path: 'variables/bash_version.html',
          ...L('A string describing the version of this instance of Bash, e.g. <code>5.2.15(1)-release</code>.',
            'echo "$BASH_VERSION"', [`echo "$BASH_VERSION"`]) },
    ],
};

const LUA = {
    meta: { id: 'lua', name: 'Lua', color: '#000080', icon: 'L', schema: 'dash' },
    symbols: [
        { name: 'string.format', type: 'Function', path: 'lib/string.html', fragment: 'format', anchor: 'format',
          ...L('Return a formatted version of its variable number of arguments following the description given in <code>format</code> (a <code>printf</code>-like string).',
            'string.format(formatstring, ...)',
            [`print(string.format("%d/%d = %.2f", 3, 7, 3/7))\nprint(string.format("[%-8s]", "hi"))`],
            [{ name: 'formatstring', type: 'string', desc: 'A format string with <code>%</code> directives.' }],
            'The formatted string.') },
        { name: 'string.gsub', type: 'Function', path: 'lib/string.html', fragment: 'gsub', anchor: 'gsub',
          ...L('Return a copy of <code>s</code> in which all (or the first <code>n</code>) occurrences of the pattern have been replaced by <code>repl</code>, plus the number of substitutions made.',
            'string.gsub(s, pattern, repl [, n])',
            [`local out, count = string.gsub("hello world", "o", "0")\nprint(out, count)   -- hell0 w0rld   2`],
            [{ name: 's', type: 'string', desc: 'The subject string.' },
             { name: 'pattern', type: 'string', desc: 'A Lua pattern to match.' },
             { name: 'repl', type: 'string|table|function', desc: 'Replacement value.' }],
            'The result string and the number of substitutions.') },
        { name: 'string.match', type: 'Function', path: 'lib/string.html', fragment: 'match', anchor: 'match',
          ...L('Look for the first match of <code>pattern</code> in <code>s</code>. If found, return the captures; otherwise return <code>nil</code>.',
            'string.match(s, pattern [, init])',
            [`local y, m, d = string.match("2024-06-20", "(%d+)-(%d+)-(%d+)")\nprint(y, m, d)`]) },
        { name: 'table.insert', type: 'Function', path: 'lib/table.html', fragment: 'insert', anchor: 'insert',
          ...L('Insert element <code>value</code> at position <code>pos</code> in <code>list</code>, shifting up other elements. The default <code>pos</code> is <code>#list+1</code> (append).',
            'table.insert(list, [pos,] value)',
            [`local t = {1, 2, 3}\ntable.insert(t, 4)        -- append\ntable.insert(t, 1, 0)     -- prepend`]) },
        { name: 'table.remove', type: 'Function', path: 'lib/table.html', fragment: 'remove', anchor: 'remove',
          ...L('Remove from <code>list</code> the element at position <code>pos</code>, shifting down other elements, and return its value. Default <code>pos</code> is <code>#list</code>.',
            'table.remove(list [, pos])',
            [`local t = {1, 2, 3}\nlocal last = table.remove(t)   -- 3`]) },
        { name: 'table.sort', type: 'Function', path: 'lib/table.html', fragment: 'sort', anchor: 'sort',
          ...L('Sort <code>list</code> in place, from <code>list[1]</code> to <code>list[#list]</code>, using the optional <code>comp</code> ordering function.',
            'table.sort(list [, comp])',
            [`local t = {3, 1, 2}\ntable.sort(t)\ntable.sort(t, function(a, b) return a > b end)`]) },
        { name: 'pairs', type: 'Function', path: 'manual/iteration.html',
          ...L('Return three values (the <code>next</code> function, the table, and <code>nil</code>) so that the construct <code>for k,v in pairs(t)</code> iterates over all key/value pairs.',
            'pairs(t)',
            [`for k, v in pairs({a = 1, b = 2}) do\n  print(k, v)\nend`]) },
        { name: 'ipairs', type: 'Function', path: 'manual/iteration.html',
          ...L('Return an iterator that traverses the sequence part of <code>t</code> (<code>1, 2, ...</code>) until the first absent index.',
            'ipairs(t)',
            [`for i, v in ipairs({"a", "b", "c"}) do\n  print(i, v)\nend`]) },
        { name: 'pcall', type: 'Function', path: 'manual/errors.html',
          ...L('Call function <code>f</code> in protected mode. Catches any error; returns <code>true</code> plus the call results on success, or <code>false</code> plus the error object on failure.',
            'pcall(f [, arg1, ...])',
            [`local ok, err = pcall(function() error("boom") end)\nprint(ok, err)   -- false   ...: boom`]) },
        { name: 'setmetatable', type: 'Function', path: 'manual/metatables.html',
          ...L('Set the metatable for table <code>t</code> to <code>metatable</code> (or remove it with <code>nil</code>) and return <code>t</code>. Metatables drive operator overloading and inheritance.',
            'setmetatable(t, metatable)',
            [`local Vec = {}\nVec.__index = Vec\nlocal v = setmetatable({x = 1}, Vec)`]) },
        { name: 'coroutine.create', type: 'Function', path: 'manual/coroutines.html',
          ...L('Create a new coroutine with body <code>f</code>. <code>f</code> must be a function. Return an object of type <code>thread</code>.',
            'coroutine.create(f)',
            [`local co = coroutine.create(function(a)\n  print(coroutine.yield(a + 1))\nend)\ncoroutine.resume(co, 10)`]) },
        { name: 'coroutine.yield', type: 'Function', path: 'manual/coroutines.html',
          ...L('Suspend the running coroutine. Any arguments to <code>yield</code> are passed as results to <code>resume</code>.',
            'coroutine.yield(...)',
            [`coroutine.yield(value)`]) },
        { name: '_G', type: 'Variable', path: 'manual/environment.html',
          ...L('A global table that holds the global environment. Lua itself does not use this variable; changing its value does not affect any environment.',
            '_G',
            [`_G.x = 10\nprint(x)   -- 10`]) },
        { name: 'LUA_PATH', type: 'Constant', path: 'manual/environment.html',
          ...L('The environment variable consulted by <code>require</code> to build the search path for Lua modules (templates with <code>?</code> substituted by the module name).',
            'LUA_PATH', [`export LUA_PATH="./?.lua;/usr/share/lua/?.lua"`]) },
    ],
};

// ZDash / Core Data corpus. Same symbol shape; the generator writes the
// normalized ztoken/... tables (NO searchIndex) so the registry must build the
// VIEW to query it.
const REDIS = {
    meta: { id: 'redis', name: 'Redis', color: '#dc382d', icon: 'R', schema: 'zdash' },
    symbols: [
        { name: 'GET', type: 'Command', path: 'commands/get.html',
          ...L('Get the value of <code>key</code>. If the key does not exist the special value <code>nil</code> is returned. An error is returned if the value is not a string.',
            'GET key', [`> SET mykey "Hello"\n> GET mykey\n"Hello"`], [], 'The value of <code>key</code>, or <code>nil</code>.') },
        { name: 'SET', type: 'Command', path: 'commands/set.html',
          ...L('Set <code>key</code> to hold the string <code>value</code>. Existing values are overwritten regardless of type. Options control expiry and conditional set.',
            'SET key value [EX seconds] [NX|XX]',
            [`> SET mykey "Hello" EX 60\nOK\n> SET lock 1 NX\nOK`],
            [{ name: 'EX seconds', type: 'option', desc: 'Set an expire time, in seconds.' },
             { name: 'NX', type: 'flag', desc: 'Only set the key if it does not already exist.' }],
            '<code>OK</code> if set, or <code>nil</code> when a NX/XX condition is not met.') },
        { name: 'DEL', type: 'Command', path: 'commands/del.html',
          ...L('Remove the specified keys. A key is ignored if it does not exist.',
            'DEL key [key ...]', [`> DEL k1 k2 k3\n(integer) 2`], [], 'The number of keys that were removed.') },
        { name: 'EXPIRE', type: 'Command', path: 'commands/expire.html', fragment: 'expire', anchor: 'expire',
          ...L('Set a timeout on <code>key</code>. After the timeout the key is automatically deleted. The timeout is cleared by commands that overwrite the value.',
            'EXPIRE key seconds [NX|XX|GT|LT]',
            [`> EXPIRE session:42 300\n(integer) 1`], [], '1 if the timeout was set, 0 if the key does not exist.') },
        { name: 'INCR', type: 'Command', path: 'commands/incr.html',
          ...L('Increment the number stored at <code>key</code> by one. If the key does not exist it is set to 0 first. An error is returned if the value cannot be parsed as an integer.',
            'INCR key', [`> SET counter 10\n> INCR counter\n(integer) 11`], [], 'The value of <code>key</code> after the increment.') },
        { name: 'HSET', type: 'Command', path: 'commands/hset.html',
          ...L('Set <code>field</code> in the hash stored at <code>key</code> to <code>value</code>. Creates the hash if it does not exist.',
            'HSET key field value [field value ...]',
            [`> HSET user:1 name "Ada" age 36\n(integer) 2`], [], 'The number of fields that were added.') },
        { name: 'HGETALL', type: 'Command', path: 'commands/hgetall.html',
          ...L('Return all fields and values of the hash stored at <code>key</code>, as a flat array of field/value pairs.',
            'HGETALL key', [`> HGETALL user:1\n1) "name"\n2) "Ada"`]) },
        { name: 'LPUSH', type: 'Command', path: 'commands/lpush.html',
          ...L('Insert all the specified values at the head of the list stored at <code>key</code>. Creates the list if needed.',
            'LPUSH key element [element ...]',
            [`> LPUSH queue a b c\n(integer) 3\n> LRANGE queue 0 -1\n1) "c" ...`], [], 'The length of the list after the push.') },
        { name: 'LRANGE', type: 'Command', path: 'commands/lrange.html',
          ...L('Return the specified elements of the list stored at <code>key</code>. Offsets <code>start</code> and <code>stop</code> are zero-based; negatives count from the end.',
            'LRANGE key start stop', [`> LRANGE mylist 0 -1`]) },
        { name: 'ZADD', type: 'Command', path: 'commands/zadd.html',
          ...L('Add members with the given scores to the sorted set stored at <code>key</code>, updating the score of existing members.',
            'ZADD key [NX|XX] score member [score member ...]',
            [`> ZADD board 100 alice 90 bob\n(integer) 2`]) },
        { name: 'SUBSCRIBE', type: 'Command', path: 'commands/subscribe.html',
          ...L('Subscribe the client to the given channels. Once subscribed the client enters a special mode and receives published messages.',
            'SUBSCRIBE channel [channel ...]', [`> SUBSCRIBE news.tech\nReading messages...`]) },
        { name: 'maxmemory', type: 'Variable', path: 'config/maxmemory.html',
          ...L('Configuration directive that sets the memory limit. When reached, Redis applies the configured <code>maxmemory-policy</code> eviction.',
            'maxmemory 256mb', [`# redis.conf\nmaxmemory 256mb\nmaxmemory-policy allkeys-lru`]) },
        { name: 'OBJECT ENCODING', type: 'Command', path: 'commands/object-encoding.html',
          ...L('Return the internal encoding used by the Redis object stored at <code>key</code> (e.g. <code>int</code>, <code>embstr</code>, <code>listpack</code>, <code>skiplist</code>).',
            'OBJECT ENCODING key', [`> SET n 100\n> OBJECT ENCODING n\n"int"`]) },
    ],
};

// Pad each bundle to a realistic size (30-80 symbols) with deterministic,
// templated-but-plausible extra entries, so the rail counts and the merged
// LIMIT/scan are exercised at scale. Hand-authored symbols above stay first.
function pad(bundle, extras) {
    for (const [name, type, seg, blurb, sig, ex] of extras) {
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        bundle.symbols.push({
            name, type, path: `${seg}/${slug}.html`,
            ...L(blurb, sig, [ex]),
        });
    }
}

pad(BASH, [
    ['cd', 'Builtin', 'builtins', 'Change the current working directory to <code>dir</code>. With no argument, change to <code>$HOME</code>.', 'cd [dir]', 'cd /tmp && pwd'],
    ['pwd', 'Builtin', 'builtins', 'Print the absolute pathname of the current working directory.', 'pwd [-LP]', 'pwd -P'],
    ['export', 'Builtin', 'builtins', 'Mark each <code>name</code> for automatic export to the environment of subsequently executed commands.', 'export [-fn] [name[=value] ...]', 'export PATH="$HOME/bin:$PATH"'],
    ['local', 'Builtin', 'builtins', 'Create a local variable visible only within the current function and its callees.', 'local [option] name[=value] ...', 'f(){ local x=1; }'],
    ['source', 'Builtin', 'builtins', 'Read and execute commands from <code>filename</code> in the current shell context.', 'source filename [arguments]', 'source ~/.bashrc'],
    ['eval', 'Builtin', 'builtins', 'Concatenate the arguments into a single command and execute it in the current shell.', 'eval [arg ...]', 'eval "$cmd"'],
    ['exec', 'Builtin', 'builtins', 'Replace the shell with <code>command</code> without creating a new process.', 'exec [command [arguments]]', 'exec 3< file.txt'],
    ['shift', 'Builtin', 'builtins', 'Rename the positional parameters $N+1 ... to $1 ..., dropping the first N.', 'shift [n]', 'shift 2'],
    ['test', 'Builtin', 'builtins', 'Evaluate a conditional expression and return 0 (true) or 1 (false).', 'test expr  /  [ expr ]', '[ -f file ] && echo yes'],
    ['set', 'Builtin', 'builtins', 'Set or unset shell options and positional parameters.', 'set [-abefhkmnptuvxBCHP] [--] [arg ...]', 'set -euo pipefail'],
    ['unset', 'Builtin', 'builtins', 'Remove each named variable or function.', 'unset [-fv] [name ...]', 'unset TMPDIR'],
    ['alias', 'Builtin', 'builtins', 'Define or display aliases for commands.', 'alias [name[=value] ...]', "alias ll='ls -la'"],
    ['type', 'Builtin', 'builtins', 'Indicate how each name would be interpreted if used as a command.', 'type [-afptP] name ...', 'type -a python'],
    ['mapfile', 'Builtin', 'builtins', 'Read lines from standard input into an indexed array variable.', 'mapfile [-t] [array]', 'mapfile -t lines < file'],
    ['HOME', 'Variable', 'variables', 'The home directory of the current user; the default argument to <code>cd</code>.', 'echo "$HOME"', 'cd "$HOME"'],
    ['PATH', 'Variable', 'variables', 'A colon-separated list of directories searched for commands.', 'echo "$PATH"', 'PATH="$PATH:/opt/bin"'],
    ['PWD', 'Variable', 'variables', 'The current working directory as set by the <code>cd</code> builtin.', 'echo "$PWD"', 'echo "$PWD"'],
    ['RANDOM', 'Variable', 'variables', 'Each reference expands to a pseudo-random integer between 0 and 32767.', 'echo $RANDOM', 'n=$((RANDOM % 100))'],
    ['PS2', 'Variable', 'variables', 'The secondary prompt string, printed when a command needs more input.', 'PS2="> "', 'PS2="cont> "'],
    ['BASHPID', 'Variable', 'variables', 'The process ID of the current Bash process (unlike $$ in subshells).', 'echo $BASHPID', 'echo $BASHPID'],
    ['Brace Expansion', 'Guide', 'syntax', 'Generate arbitrary strings: <code>{a,b,c}</code> and sequences <code>{1..5}</code> expand before other expansions.', '{a,b}  {1..10}  {a..z}', 'echo file{1..3}.txt'],
    ['Command Substitution', 'Guide', 'syntax', 'Replace <code>$(command)</code> with its standard output.', '$(command)  `command`', 'now=$(date +%s)'],
    ['Arithmetic Expansion', 'Guide', 'syntax', 'Evaluate an integer arithmetic expression with <code>$(( ))</code>.', '$(( expression ))', 'echo $(( (1+2) * 3 ))'],
    ['Process Substitution', 'Guide', 'syntax', 'Treat the output of a process as a file with <code>&lt;(list)</code>.', '<(list)  >(list)', 'diff <(sort a) <(sort b)'],
    ['Here Document', 'Guide', 'syntax', 'Redirect a block of literal input to a command with <code>&lt;&lt;</code>.', 'cmd <<DELIM ... DELIM', 'cat <<EOF\nhi\nEOF'],
    ['Globbing', 'Guide', 'syntax', 'Filename expansion with <code>*</code>, <code>?</code> and <code>[...]</code> character classes.', '*.txt  file?.log  [a-c]*', 'ls *.md'],
]);

pad(LUA, [
    ['print', 'Function', 'manual', 'Receive any number of arguments and print their values to stdout, separated by tabs.', 'print(...)', 'print("hi", 1, true)'],
    ['type', 'Function', 'manual', 'Return the type of its only argument, coded as a string.', 'type(v)', 'print(type({}))   -- table'],
    ['tostring', 'Function', 'manual', 'Convert a value of any type to a human-readable string.', 'tostring(v)', 'tostring(42)   -- "42"'],
    ['tonumber', 'Function', 'manual', 'Try to convert its argument to a number, optionally in a given base.', 'tonumber(v [, base])', 'tonumber("ff", 16)   -- 255'],
    ['assert', 'Function', 'manual', 'Raise an error when the value of its argument is false; otherwise return all arguments.', 'assert(v [, message])', 'assert(x > 0, "must be positive")'],
    ['error', 'Function', 'manual', 'Terminate the last protected function and propagate an error object.', 'error(message [, level])', 'error("boom")'],
    ['select', 'Function', 'manual', 'Return the number of extra arguments, or arguments after index n.', 'select(n, ...)', 'print(select("#", 1, 2, 3))'],
    ['rawget', 'Function', 'manual', 'Get <code>t[k]</code> without invoking the <code>__index</code> metamethod.', 'rawget(t, k)', 'rawget(t, "x")'],
    ['rawset', 'Function', 'manual', 'Set <code>t[k] = v</code> without invoking the <code>__newindex</code> metamethod.', 'rawset(t, k, v)', 'rawset(t, "x", 1)'],
    ['require', 'Function', 'manual', 'Load and run a module, returning its value and caching it for reuse.', 'require(modname)', 'local json = require("json")'],
    ['string.find', 'Function', 'lib', 'Look for the first match of a pattern; return the start and end indices.', 'string.find(s, pattern [, init])', 'string.find("hello", "l")   -- 3 3'],
    ['string.sub', 'Function', 'lib', 'Return the substring of <code>s</code> from <code>i</code> to <code>j</code>.', 'string.sub(s, i [, j])', 'string.sub("hello", 2, 4)   -- ell'],
    ['string.rep', 'Function', 'lib', 'Return a string that is <code>n</code> copies of <code>s</code> concatenated.', 'string.rep(s, n [, sep])', 'string.rep("ab", 3)   -- ababab'],
    ['string.upper', 'Function', 'lib', 'Return a copy of <code>s</code> with lowercase letters uppercased.', 'string.upper(s)', 'string.upper("hi")   -- HI'],
    ['string.len', 'Function', 'lib', 'Return the byte length of the string <code>s</code>.', 'string.len(s)', 'string.len("hello")   -- 5'],
    ['table.concat', 'Function', 'lib', 'Join the elements of a list into a string with an optional separator.', 'table.concat(list [, sep])', 'table.concat({1,2,3}, ",")'],
    ['table.unpack', 'Function', 'lib', 'Return the elements of a list as multiple values.', 'table.unpack(list [, i [, j]])', 'print(table.unpack({1,2,3}))'],
    ['math.floor', 'Function', 'lib', 'Return the largest integer less than or equal to <code>x</code>.', 'math.floor(x)', 'math.floor(3.7)   -- 3'],
    ['math.random', 'Function', 'lib', 'Return a pseudo-random number; ranges depend on the arguments.', 'math.random([m [, n]])', 'math.random(1, 6)'],
    ['math.max', 'Function', 'lib', 'Return the maximum value among its arguments.', 'math.max(x, ...)', 'math.max(3, 9, 4)   -- 9'],
    ['os.time', 'Function', 'lib', 'Return the current time as a number, or the time for a given table.', 'os.time([t])', 'os.time()'],
    ['os.date', 'Function', 'lib', 'Return a string or table describing a date and time.', 'os.date([format [, time]])', 'os.date("%Y-%m-%d")'],
    ['io.open', 'Function', 'lib', 'Open a file in the given mode, returning a file handle or nil plus error.', 'io.open(filename [, mode])', 'local f = io.open("x.txt", "r")'],
    ['io.read', 'Function', 'lib', 'Read from the default input file according to the given formats.', 'io.read(...)', 'local line = io.read("l")'],
    ['next', 'Function', 'manual', 'Allow a program to traverse all fields of a table one key at a time.', 'next(t [, key])', 'next({a=1})'],
]);

pad(REDIS, [
    ['MSET', 'Command', 'commands', 'Set multiple keys to multiple values in a single atomic operation.', 'MSET key value [key value ...]', '> MSET a 1 b 2\nOK'],
    ['MGET', 'Command', 'commands', 'Return the values of all specified keys; missing keys yield nil.', 'MGET key [key ...]', '> MGET a b c'],
    ['EXISTS', 'Command', 'commands', 'Return whether each key exists, counting duplicates.', 'EXISTS key [key ...]', '> EXISTS a b\n(integer) 1'],
    ['TTL', 'Command', 'commands', 'Return the remaining time to live of a key, in seconds.', 'TTL key', '> TTL session:42\n(integer) 290'],
    ['PERSIST', 'Command', 'commands', 'Remove the existing timeout on a key, making it persistent.', 'PERSIST key', '> PERSIST session:42\n(integer) 1'],
    ['DECR', 'Command', 'commands', 'Decrement the integer value of a key by one.', 'DECR key', '> DECR counter\n(integer) 9'],
    ['INCRBY', 'Command', 'commands', 'Increment the integer value of a key by the given amount.', 'INCRBY key increment', '> INCRBY counter 5'],
    ['APPEND', 'Command', 'commands', 'Append a value to a key, returning the new length.', 'APPEND key value', '> APPEND msg " world"'],
    ['STRLEN', 'Command', 'commands', 'Return the length of the string value stored at a key.', 'STRLEN key', '> STRLEN mykey\n(integer) 5'],
    ['RPUSH', 'Command', 'commands', 'Append values to the tail of a list, creating it if needed.', 'RPUSH key element [element ...]', '> RPUSH q a b'],
    ['LPOP', 'Command', 'commands', 'Remove and return the first elements of a list.', 'LPOP key [count]', '> LPOP q'],
    ['LLEN', 'Command', 'commands', 'Return the length of the list stored at a key.', 'LLEN key', '> LLEN q\n(integer) 3'],
    ['SADD', 'Command', 'commands', 'Add the specified members to the set stored at a key.', 'SADD key member [member ...]', '> SADD tags a b c'],
    ['SMEMBERS', 'Command', 'commands', 'Return all the members of the set stored at a key.', 'SMEMBERS key', '> SMEMBERS tags'],
    ['SISMEMBER', 'Command', 'commands', 'Return whether a member belongs to the set stored at a key.', 'SISMEMBER key member', '> SISMEMBER tags a\n(integer) 1'],
    ['ZRANGE', 'Command', 'commands', 'Return a range of members in a sorted set, by index.', 'ZRANGE key start stop [WITHSCORES]', '> ZRANGE board 0 -1'],
    ['ZSCORE', 'Command', 'commands', 'Return the score of a member in a sorted set.', 'ZSCORE key member', '> ZSCORE board alice\n"100"'],
    ['HGET', 'Command', 'commands', 'Return the value of a field in the hash stored at a key.', 'HGET key field', '> HGET user:1 name\n"Ada"'],
    ['HDEL', 'Command', 'commands', 'Remove the specified fields from the hash stored at a key.', 'HDEL key field [field ...]', '> HDEL user:1 age'],
    ['PUBLISH', 'Command', 'commands', 'Post a message to the given channel, returning the number of receivers.', 'PUBLISH channel message', '> PUBLISH news.tech "hi"'],
    ['KEYS', 'Command', 'commands', 'Return all keys matching a glob-style pattern (avoid in production).', 'KEYS pattern', '> KEYS user:*'],
    ['SCAN', 'Command', 'commands', 'Incrementally iterate the keyspace using a cursor.', 'SCAN cursor [MATCH pattern] [COUNT n]', '> SCAN 0 MATCH user:*'],
    ['FLUSHDB', 'Command', 'commands', 'Delete all keys in the currently selected database.', 'FLUSHDB [ASYNC|SYNC]', '> FLUSHDB\nOK'],
    ['DBSIZE', 'Command', 'commands', 'Return the number of keys in the currently selected database.', 'DBSIZE', '> DBSIZE\n(integer) 42'],
    ['save', 'Variable', 'config', 'Configuration directive controlling RDB snapshot save points.', 'save 900 1', '# redis.conf\nsave 900 1\nsave 300 10'],
    ['appendonly', 'Variable', 'config', 'Enable the append-only file (AOF) persistence mode.', 'appendonly yes', '# redis.conf\nappendonly yes'],
]);

const BUNDLES = [BASH, LUA, REDIS];

// ---- Writers -------------------------------------------------------------
// Build siblings (cross-link "See also") within the same top path segment.
function siblingsFor(symbols, sym) {
    const seg = sym.path.split('/')[0];
    return symbols.filter((s) => s !== sym && s.path.split('/')[0] === seg && s.path !== sym.path).slice(0, 5);
}

// Dash schema: a plain `searchIndex` table, exactly as make-docset.mjs.
function writeDashIndex(dbPath, symbols) {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE searchIndex(
        id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);`);
    const ins = db.prepare('INSERT INTO searchIndex(name, type, path, fragment) VALUES (?,?,?,?)');
    db.exec('BEGIN');
    for (const s of symbols) ins.run(s.name, s.type, s.path, s.fragment || null);
    db.exec('COMMIT');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_name ON searchIndex (name COLLATE NOCASE);`);
    db.close();
}

// ZDash / Core Data schema: the normalized tables Dash produces from Apple's
// docsets. NO searchIndex table — the registry creates the compat VIEW at load
// time to query it. Column names/joins must match that view exactly:
//   ztoken.ztokenname, ztokentype.ztypename, zfilepath.zpath,
//   ztokenmetainformation.zanchor, joined via z_pk foreign keys.
function writeZDashIndex(dbPath, symbols) {
    const db = new DatabaseSync(dbPath);
    db.exec(`
        CREATE TABLE ztokentype (z_pk INTEGER PRIMARY KEY, ztypename TEXT);
        CREATE TABLE zfilepath  (z_pk INTEGER PRIMARY KEY, zpath TEXT);
        CREATE TABLE ztokenmetainformation (
            z_pk INTEGER PRIMARY KEY, zanchor TEXT, zfile INTEGER,
            FOREIGN KEY(zfile) REFERENCES zfilepath(z_pk));
        CREATE TABLE ztoken (
            z_pk INTEGER PRIMARY KEY, ztokenname TEXT,
            ztokentype INTEGER, zmetainformation INTEGER,
            FOREIGN KEY(ztokentype) REFERENCES ztokentype(z_pk),
            FOREIGN KEY(zmetainformation) REFERENCES ztokenmetainformation(z_pk));
    `);
    // Intern type names and file paths (Core Data normalization).
    const typeIds = new Map(), pathIds = new Map();
    const insType = db.prepare('INSERT INTO ztokentype(ztypename) VALUES (?)');
    const insPath = db.prepare('INSERT INTO zfilepath(zpath) VALUES (?)');
    const insMeta = db.prepare('INSERT INTO ztokenmetainformation(zanchor, zfile) VALUES (?,?)');
    const insTok  = db.prepare('INSERT INTO ztoken(ztokenname, ztokentype, zmetainformation) VALUES (?,?,?)');
    db.exec('BEGIN');
    for (const s of symbols) {
        if (!typeIds.has(s.type)) typeIds.set(s.type, insType.run(s.type).lastInsertRowid);
        if (!pathIds.has(s.path)) pathIds.set(s.path, insPath.run(s.path).lastInsertRowid);
        const metaId = insMeta.run(s.fragment || null, pathIds.get(s.path)).lastInsertRowid;
        insTok.run(s.name, typeIds.get(s.type), metaId);
    }
    db.exec('COMMIT');
    db.close();
}

// Every file under `dir`, as { relPath, data } with '/'-joined relPaths — the
// shape import.mjs collectFromFiles hands docsetToDocDb.
function readTree(dir) {
    const entries = [];
    const walk = (d) => {
        for (const ent of readdirSync(d, { withFileTypes: true })) {
            const full = join(d, ent.name);
            if (ent.isDirectory()) walk(full);
            else entries.push({ relPath: relative(dir, full).split(sep).join('/'), data: new Uint8Array(readFileSync(full)) });
        }
    };
    walk(dir);
    return entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

const sqlite3 = await sqlite3InitModule();
const manifest = [];
for (const b of BUNDLES) {
    const bundleDir = `${capitalize(b.meta.name)}.docset`;
    const contents = join(root, bundleDir, 'Contents');
    const resources = join(contents, 'Resources');
    const documents = join(resources, 'Documents');
    mkdirSync(documents, { recursive: true });

    // Per-bundle doc stylesheet. Pages live at Documents/<seg>/<file>.html (one
    // subdir deep), so they reference ../_doc.css -> Documents/_doc.css.
    writeFileSync(join(documents, '_doc.css'), DOC_CSS);

    // HTML pages. Symbols can share a page (anchors): write each unique path once.
    const written = new Set();
    for (const s of b.symbols) {
        if (written.has(s.path)) continue;
        written.add(s.path);
        // For a shared page, gather every symbol on it so anchors all resolve.
        const onPage = b.symbols.filter((x) => x.path === s.path);
        const full = join(documents, s.path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, multiPage(b.meta, onPage, siblingsFor(b.symbols, s)));
    }

    // Index (schema-specific).
    const idxPath = join(resources, 'docSet.dsidx');
    if (b.meta.schema === 'zdash') writeZDashIndex(idxPath, b.symbols);
    else writeDashIndex(idxPath, b.symbols);

    // Per-bundle meta.json (the identity that REPLACES path heuristics).
    const meta = {
        ...b.meta,
        bundle: bundleDir,
        index: 'Contents/Resources/docSet.dsidx',
        documents: 'Contents/Resources/Documents',
    };
    writeFileSync(join(contents, 'meta.json'), JSON.stringify(meta, null, 2));

    // Convert the bundle to one docdb file, exactly as an import does.
    const bytes = await docsetToDocDb(sqlite3, { meta, entries: readTree(join(root, bundleDir)) });
    writeFileSync(join(out, `${meta.id}.docdb`), bytes);
    // The manifest entry opfs.installDocDb would write for it.
    manifest.push({ id: meta.id, name: meta.name, color: meta.color, icon: meta.icon, documents: '', docdb: 1 });
    console.log(`Built ${meta.id}.docdb  (from ${b.meta.schema}, ${b.symbols.length} symbols, ${bytes.length} bytes)`);
}

writeFileSync(join(out, 'index.json'), JSON.stringify({ docsets: manifest }, null, 2));
rmSync(root, { recursive: true, force: true });
console.log(`Wrote web/tests/fixtures/docdb/index.json  (${manifest.length} docsets)`);

function capitalize(s) { return s[0].toUpperCase() + s.slice(1); }

// Render a page that may host several anchored symbols (multi-symbol HTML file).
function multiPage(ds, onPage, siblings) {
    if (onPage.length === 1) return page(ds, onPage[0], siblings);
    // Multi-symbol page: stack each symbol as an anchored section.
    const sections = onPage.map((sym) => {
        const [glyph, sv] = TYPE_SIG[sym.type] || ['?', 'default'];
        const examples = sym.examples.map((ex) => `<pre><code>${code(ex)}</code></pre>`).join('');
        return `<section class="sym">
  <div class="ref-kind"><span class="ref-sigil" style="--sig:var(--t-${sv})">${glyph}</span><span class="dot"></span>${esc(ds.name)} &middot; ${esc(sym.type)}</div>
  <h1 id="${esc(sym.anchor || sym.name)}">${esc(sym.name)}</h1>
  <p class="lead">${sym.lead}</p>
  <h2>Syntax</h2>
  <pre class="sig"><code>${code(sym.sig)}</code></pre>
  ${paramsTable(sym.params)}
  ${sym.returns ? `<h2>Returns</h2><p>${sym.returns}</p>` : ''}
  <h2>Example${sym.examples.length > 1 ? 's' : ''}</h2>
  ${examples}
</section>`;
    }).join('\n<hr style="border:0;border-top:1px solid var(--line);margin:40px 0">\n');
    return `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(onPage[0].path)} — ${esc(ds.name)}</title>
<script>${BOOTSTRAP}</script>
<link rel="stylesheet" href="../_doc.css">
</head>
<body>
<article class="ref" style="--brand:${ds.color}">
  ${sections}
  ${seeAlso(onPage[0], siblings)}
  <footer class="ref-foot">${esc(ds.name)} &middot; ${esc(onPage[0].path)}</footer>
</article>
</body>
</html>`;
}
