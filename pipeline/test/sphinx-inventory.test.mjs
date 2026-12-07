// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for sphinx-inventory.mjs (Sphinx objects.inv v2 -> search entries).
//   node pipeline/test/sphinx-inventory.test.mjs

import { parseInventory, inventoryEntries } from '../sphinx-inventory.mjs';
import { makeInventory } from './fixtures/make-inventory.mjs';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error('  ✗', m); } };
console.log('sphinx-inventory.test');

const inv = makeInventory([
  'pkg py:module 0 api.html#module-$ -',
  'pkg.Helper py:class 1 api.html#$ -',
  'pkg.Helper.render py:method 1 api.html#$ -',
  'pkg.make py:function 1 api.html#$ Make a thing',
  'pkg.VALUE py:data 1 api.html#$ -',
  'pkg.Hidden py:class -1 api.html#$ -',
  'pkg.Gone py:class 1 missing.html#$ -',
  'pkg.Dir py:class 1 dir/#$ -',
  'pkg.Root py:function 1 #$ -',
  'CRISPY_FAIL_SILENTLY std:setting 1 settings.html#std-setting-$ -',
  'crispy std:templatefilter 1 filters.html#$ -',
  'demo.func js:function 1 api.html#$ -',
  'intro std:doc -1 intro.html Introduction',
  'my label std:label -1 intro.html#my-label My label',
  'some term std:term -1 glossary.html#term-some-term -',
  'pkg.Bad py:function 1 api.html#%E0%A4%A -',
]);

const p = parseInventory(inv);
ok(p.project === 'demo' && p.version === '2.4', `header parsed (${p.project} ${p.version})`);
ok(p.items.length === 16, `16 items (got ${p.items.length})`);
const label = p.items.find((i) => i.role === 'label');
ok(label && label.name === 'my label' && label.domain === 'std' && label.priority === -1, 'names with spaces parse');
const helper = p.items.find((i) => i.name === 'pkg.Helper');
ok(helper.uri === 'api.html#pkg.Helper', `$ expands to the name (${helper.uri})`);
ok(p.items.find((i) => i.name === 'pkg').uri === 'api.html#module-pkg', 'module-$ expands');
ok(helper.dispname === 'pkg.Helper' && p.items.find((i) => i.name === 'pkg.make').dispname === 'Make a thing', 'dispname "-" means the name');

let threw = false;
try { parseInventory(Buffer.from('# Sphinx inventory version 1\n# Project: x\n# Version: 1\nfoo mod bar.html\n')); } catch (e) { threw = /version 2/.test(e.message); }
ok(threw, 'v1 inventories are rejected');
threw = false;
try { parseInventory(Buffer.from('<html>not found</html>')); } catch { threw = true; }
ok(threw, 'non-inventory bytes are rejected');

const pages = new Map([
  ['api', '<h1>API</h1><dt id="module-pkg"></dt><dt id="pkg.Helper"></dt><dt id="pkg.Helper.render"></dt><dt id="pkg.make"></dt><dt id="demo.func"></dt>'],
  ['dir/index', '<dt id="pkg.Dir"></dt>'],
  ['index', '<dt id="pkg.Root"></dt>'],
  ['settings', '<h1>Settings</h1>'],
  ['filters', "<dt id='crispy'></dt>"],
  ['intro', '<h1>Intro</h1>'],
  ['glossary', '<dt id="term-some-term"></dt>'],
]);
const es = inventoryEntries(p.items, pages);
const by = (n) => es.find((e) => e.name === n);
ok(by('pkg')?.type === 'Module' && by('pkg').path === 'api' && by('pkg').fragment === 'module-pkg', 'module entry');
ok(by('pkg.Helper')?.type === 'Class' && by('pkg.Helper').fragment === 'pkg.Helper', 'class entry with anchor');
ok(by('pkg.Helper.render')?.type === 'Method', 'method entry');
ok(by('pkg.make')?.type === 'Function', 'function keeps the object name, not the dispname');
ok(by('pkg.VALUE')?.type === 'Variable' && by('pkg.VALUE').fragment === null, 'anchor missing from the scraped page -> page-level entry');
ok(!by('pkg.Hidden'), 'priority -1 objects are skipped');
ok(!by('pkg.Gone'), 'objects on pages that were not scraped are skipped');
ok(by('pkg.Dir')?.path === 'dir/index', 'dirhtml uri maps to <dir>/index');
ok(by('pkg.Root')?.path === 'index', 'empty page part maps to index');
ok(by('CRISPY_FAIL_SILENTLY')?.type === 'Setting' && by('CRISPY_FAIL_SILENTLY').fragment === null, 'std:setting -> Setting');
ok(by('crispy')?.type === 'Filter' && by('crispy').fragment === 'crispy', "std:templatefilter -> Filter (single-quoted id)");
ok(by('demo.func')?.type === 'Function', 'other domains map by role');
ok(!by('intro') && !by('my label') && !by('some term'), 'std:doc, std:label and std:term are left to the page entries');
ok(by('pkg.Bad')?.fragment === null, 'malformed %-escape in a uri does not throw');
ok(es.length === 11, `11 entries (got ${es.length})`);

console.log(`  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
