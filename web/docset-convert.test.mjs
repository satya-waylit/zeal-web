// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for docset-convert.mjs (.docset bundle -> docdb).
//   node web/docset-convert.test.mjs

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { docsetToDocDb } from './docset-convert.mjs';
import { openDocDb } from './docdb.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('  ✗', msg); } };
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

const sqlite3 = await sqlite3InitModule();
console.log(`docset-convert.test — SQLite ${sqlite3.capi.sqlite3_libversion()}`);

function makeDb(sql) {
    const db = new sqlite3.oo1.DB();
    db.exec(sql);
    const bytes = sqlite3.capi.sqlite3_js_db_export(db.pointer);
    db.close();
    return bytes;
}
const IDX = 'Contents/Resources/docSet.dsidx';
const DOCS = 'Contents/Resources/Documents';
const bundle = (idxBytes, extra = {}) => ({
    meta: { id: 'x', name: 'X', color: '#123456', icon: 'x.png', index: IDX, documents: DOCS, ...extra },
    entries: [
        { relPath: 'Contents/Info.plist', data: enc('<plist/>') },
        { relPath: IDX.replace('docSet', 'DOCSET'), data: idxBytes },
        { relPath: `${DOCS}/a/b.html`, data: enc('<p>page</p>') },
        { relPath: `${DOCS}/c.html`, data: enc('<p>c</p>') },
    ],
});
const rows = (d) => {
    const out = [];
    d.db.exec({ sql: 'SELECT name, type, path, fragment FROM searchIndex ORDER BY name', rowMode: 'array', callback: (r) => out.push(r) });
    return out;
};

// Dash, no fragment column; one path carries a dash_entry marker.
const dashSql = `CREATE TABLE searchIndex(id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT);
INSERT INTO searchIndex(name,type,path) VALUES('alpha','Function','a/b.html'),('beta','Class','<dash_entry_name=x>a/b.html'),('gamma','Guide','c.html');`;
{
    const out = await docsetToDocDb(sqlite3, bundle(makeDb(dashSql)));
    const d = openDocDb(sqlite3, out);
    try {
        const r = rows(d);
        ok(r.length === 3, 'dash: 3 rows');
        ok(r[0].join('|') === 'alpha|Function|a/b.html|' && r[0][3] === null, 'dash: fragment null');
        ok(r[1][2] === 'a/b.html', 'dash: dash_entry marker stripped from path');
        ok(d.meta.id === 'x' && d.meta.name === 'X' && d.meta.color === '#123456' && d.meta.icon === 'x.png', 'meta carried');
        ok(d.meta.source === 'import', 'source import');
        ok(dec(await d.readFile('a/b.html')) === '<p>page</p>', 'readFile a/b.html');
        ok(dec(await d.readFile('c.html')) === '<p>c</p>', 'readFile c.html');
        ok((await d.readFile('Contents/Info.plist')) === null, 'Info.plist not stored');
        ok(d.db.selectValue('SELECT count(*) FROM files') === 2, 'only Documents files stored');
    } finally { d.close(); }
}

// Dash with fragment column + marker on fragment.
{
    const sql = `CREATE TABLE searchIndex(id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);
INSERT INTO searchIndex(name,type,path,fragment) VALUES('f','Function','a/b.html','<dash_entry_x=y>sec');`;
    const d = openDocDb(sqlite3, await docsetToDocDb(sqlite3, bundle(makeDb(sql))));
    try { ok(rows(d)[0][3] === 'sec', 'fragment marker stripped'); } finally { d.close(); }
}

// WAL-header Dash dsidx.
{
    const b = makeDb(dashSql);
    b[18] = 2; b[19] = 2;
    const d = openDocDb(sqlite3, await docsetToDocDb(sqlite3, bundle(b)));
    try { ok(rows(d).length === 3, 'wal header: converts'); } finally { d.close(); }
}

// ZDash.
{
    const sql = `CREATE TABLE ztoken(z_pk INTEGER PRIMARY KEY, ztokenname TEXT, zanchor TEXT, zmetainformation INTEGER, ztokentype INTEGER);
CREATE TABLE ztokenmetainformation(z_pk INTEGER PRIMARY KEY, zfile INTEGER);
CREATE TABLE zfilepath(z_pk INTEGER PRIMARY KEY, zpath TEXT);
CREATE TABLE ztokentype(z_pk INTEGER PRIMARY KEY, ztypename TEXT);
INSERT INTO ztokentype VALUES(1,'Command');
INSERT INTO zfilepath VALUES(1,'c.html');
INSERT INTO ztokenmetainformation VALUES(1,1);
INSERT INTO ztoken VALUES(1,'SET','anchor',1,1);`;
    const d = openDocDb(sqlite3, await docsetToDocDb(sqlite3, bundle(makeDb(sql))));
    try {
        const r = rows(d);
        ok(r.length === 1 && r[0].join('|') === 'SET|Command|c.html|anchor', 'zdash: four columns');
    } finally { d.close(); }
}

// Documents prefix matched case-insensitively (bundle says documents/, meta says Documents).
{
    const b = bundle(makeDb(dashSql));
    b.entries = b.entries.map((e) => ({ ...e, relPath: e.relPath.replace('/Documents/', '/documents/') }));
    const d = openDocDb(sqlite3, await docsetToDocDb(sqlite3, b));
    try { ok((await d.readFile('a/b.html')) != null, 'documents prefix: case-insensitive'); } finally { d.close(); }
}

// stripDashEntry lives here now (registry no longer converts).
{
    const { stripDashEntry } = await import('./docset-convert.mjs');
    ok(stripDashEntry('<dash_entry_a=b><dash_entry_c=d>x/y.html') === 'x/y.html', 'stripDashEntry: drops a run of markers');
}

// Missing index.
{
    let threw = null;
    const b = bundle(makeDb(dashSql)); b.entries.splice(1, 1);
    try { await docsetToDocDb(sqlite3, b); } catch (e) { threw = e; }
    ok(threw && /index/i.test(threw.message), 'missing index throws');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
