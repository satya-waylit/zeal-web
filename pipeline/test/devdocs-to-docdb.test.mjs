// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for devdocs-to-docdb.mjs (DevDocs scraper output -> docdb).
//   node pipeline/test/devdocs-to-docdb.test.mjs

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { fileURLToPath } from 'node:url';
import { devdocsToDocDb } from '../devdocs-to-docdb.mjs';
import { openDocDb } from '../../web/docdb.mjs';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeInventory } from './fixtures/make-inventory.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } };
const dec = (b) => new TextDecoder().decode(b);

const sqlite3 = await sqlite3InitModule();
console.log(`devdocs-to-docdb.test — SQLite ${sqlite3.capi.sqlite3_libversion()}`);

const dir = fileURLToPath(new URL('./fixtures/devdocs/click', import.meta.url));
const { bytes, meta } = await devdocsToDocDb(sqlite3, dir, {
    doc: 'click', version: '8', color: '#336699', icon: 'click.png', devdocsCommit: 'abc123',
});
const d = openDocDb(sqlite3, bytes);
const rows = [];
d.db.exec({ sql: 'SELECT name, type, path, fragment FROM searchIndex ORDER BY id', rowMode: 'array', callback: (r) => rows.push(r) });

ok(rows.length === 3, `3 entries (got ${rows.length})`);
const cmd = rows.find((r) => r[0] === 'click.command');
ok(cmd && cmd[1] === 'Commands' && cmd[2] === 'api.html' && cmd[3] === 'click.command', 'api#click.command split into path + fragment');
const idx = rows.find((r) => r[0] === 'Click');
ok(idx && idx[2] === 'index.html' && idx[3] === null, 'plain entry has .html and null fragment');

ok(d.meta.id === 'click@8' && meta.id === 'click@8', 'meta.id');
ok(d.meta.source === 'devdocs', 'meta.source');
ok(d.meta.release === '8.1.7', 'meta.release from fixture');
ok(d.meta.name === 'Click', 'meta.name from fixture');
ok(d.meta.devdocs_commit === 'abc123', 'devdocs_commit');
ok(d.meta.color === '#336699' && d.meta.icon === 'click.png', 'color/icon');
ok(d.meta.links && JSON.parse(d.meta.links).home.startsWith('https://'), 'links stored as JSON');
ok(!!d.meta.built_at, 'built_at');

const opts = dec(await d.readFile('guide/options.html'));
ok(opts.includes('href="../api.html#click.command"'), 'relative link gets .html before fragment');
ok(opts.includes('<link rel="stylesheet" href="../_zeal/doc.css">'), 'nested page stylesheet link');
ok(opts.includes('<main class="_zeal-doc">'), 'main wrapper');
ok(opts.includes('href="#top"') && opts.includes('href="/abs"') && opts.includes('href="mailto:a@b.c"') && opts.includes('href="../api.html"'), 'special links untouched');
ok(opts.includes('href="../chart.js.html#x"'), 'dotted page name (chart.js) is rewritten');
ok(opts.includes('href="../_images/x.png"'), 'non-page asset link untouched');
ok(!!(await d.readFile('chart.js.html')), 'dotted page stored as chart.js.html');
ok(!opts.includes('.html.html'), 'no double .html');
ok(opts.includes('_attribution'), 'DevDocs attribution kept');
const home = dec(await d.readFile('index.html'));
ok(home.includes('<link rel="stylesheet" href="_zeal/doc.css">'), 'top-level stylesheet link');
ok(home.includes('href="api.html#click.command"') && home.includes('href="guide/options.html"') && home.includes('href="https://example.com/x"'), 'index links');
ok(home.startsWith('<!DOCTYPE html>'), 'full document');
const css = await d.readFile('_zeal/doc.css');
ok(css && dec(css).includes('[data-theme=dark]'), '_zeal/doc.css present with dark theme');
d.close();

// objects.inv next to the scraper output adds the Sphinx inventory's API objects to the index.
const invDir = await mkdtemp(join(tmpdir(), 'zeal-inv-'));
await cp(dir, invDir, { recursive: true });
await writeFile(join(invDir, 'objects.inv'), makeInventory([
    'click.command py:function 1 api.html#$ -', // already a DevDocs entry: kept once, DevDocs' type wins
    'click.Group py:class 1 api.html#$ -', // anchor not in the scraped page -> page-level
    'click.Option py:class 1 guide/options.html#$ -',
    'click.gone py:function 1 nope.html#$ -', // page not scraped
]));
const inv = openDocDb(sqlite3, (await devdocsToDocDb(sqlite3, invDir, { doc: 'click', version: '8' })).bytes);
const invRows = [];
inv.db.exec({ sql: 'SELECT name, type, path, fragment FROM searchIndex ORDER BY id', rowMode: 'array', callback: (r) => invRows.push(r) });
ok(invRows.length === 5, `inventory adds 2 entries (got ${invRows.length})`);
ok(invRows.filter((r) => r[0] === 'click.command').length === 1 && invRows.find((r) => r[0] === 'click.command')[1] === 'Commands', 'duplicate of a DevDocs entry is dropped');
ok(JSON.stringify(invRows.find((r) => r[0] === 'click.Group')) === JSON.stringify(['click.Group', 'Class', 'api.html', null]), 'missing anchor -> page entry');
ok(JSON.stringify(invRows.find((r) => r[0] === 'click.Option')) === JSON.stringify(['click.Option', 'Class', 'guide/options.html', null]), 'nested page path gets .html');
ok(inv.meta.inventory === 'objects.inv 2.4', `meta.inventory records the inventory version (${inv.meta.inventory})`);
inv.close();
await rm(invDir, { recursive: true, force: true });

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
