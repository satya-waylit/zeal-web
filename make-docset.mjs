// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Builds a realistic synthetic Dash-format .dsidx (a plain SQLite file with a
// `searchIndex` table) so the spike has something to search. A real Zeal docset
// .dsidx has exactly this shape; nothing here is special to the spike.

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rmSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'docset.dsidx');
rmSync(out, { force: true });

const db = new DatabaseSync(out);

// This is the canonical Dash docset schema. Zeal opens it as-is.
db.exec(`CREATE TABLE searchIndex(
    id INTEGER PRIMARY KEY,
    name TEXT,
    type TEXT,
    path TEXT,
    fragment TEXT
);`);

// A spread of names that exercises camelCase, ::, ., /, _, word boundaries,
// plus the exact regression strings from the upstream test suite.
const seeds = [
    ['Array', 'Class', 'js/global_objects/array.html'],
    ['Array.prototype.map', 'Method', 'js/global_objects/array/map.html'],
    ['Array.prototype.filter', 'Method', 'js/global_objects/array/filter.html'],
    ['Array.prototype.reduce', 'Method', 'js/global_objects/array/reduce.html'],
    ['Array.prototype.forEach', 'Method', 'js/global_objects/array/foreach.html'],
    ['ArrayBuffer', 'Class', 'js/global_objects/arraybuffer.html'],
    ['String', 'Class', 'js/global_objects/string.html'],
    ['String.prototype.trim', 'Method', 'js/global_objects/string/trim.html'],
    ['String.prototype.split', 'Method', 'js/global_objects/string/split.html'],
    ['Publisher.prototype.toTrim', 'Method', 'api/publisher/totrim.html'],
    ['Publisher.prototype.prototype', 'Method', 'api/publisher/proto.html'],
    ['HasPermissionForPath', 'Function', 'security/haspermissionforpath.html'],
    ['str::to_string', 'Method', 'std/string/to_string.html'],
    ['std::vector', 'Class', 'cpp/container/vector.html'],
    ['std::unordered_map', 'Class', 'cpp/container/unordered_map.html'],
    ['QString::toLower', 'Method', 'qtcore/qstring.html#toLower'],
    ['QString::fromUtf8', 'Method', 'qtcore/qstring.html#fromUtf8'],
    ['os.path.join', 'Function', 'py/os.path.join.html'],
    ['os.path.dirname', 'Function', 'py/os.path.dirname.html'],
    ['Static String', 'Constant', 'misc/static_string.html'],
    ['file.ext', 'Guide', 'misc/file_ext.html'],
];

// Pad to a few thousand rows so timings are meaningful.
const modules = ['core', 'net', 'fs', 'http', 'crypto', 'stream', 'util', 'os', 'gfx', 'db'];
const verbs = ['get', 'set', 'create', 'destroy', 'update', 'parse', 'format', 'encode', 'decode', 'flush'];
const nouns = ['Buffer', 'Handle', 'Context', 'Session', 'Request', 'Response', 'Stream', 'Path', 'Token', 'Index'];
const generated = [];
for (const m of modules) {
    for (const v of verbs) {
        for (const n of nouns) {
            generated.push([`${m}::${v}${n}`, 'Method', `${m}/${v}${n}.html`]);
            generated.push([`${m}.${v}_${n.toLowerCase()}`, 'Function', `${m}/${v}_${n.toLowerCase()}.html`]);
        }
    }
}

const rows = [...seeds, ...generated];

const insert = db.prepare('INSERT INTO searchIndex(name, type, path, fragment) VALUES (?, ?, ?, ?)');
db.exec('BEGIN');
for (const [name, type, path] of rows) {
    insert.run(name, type, path, null);
}
db.exec('COMMIT');

// Zeal speeds up LIKE/ordering with a NOCASE index — replicate that write path.
db.exec(`CREATE INDEX IF NOT EXISTS idx_name ON searchIndex (name COLLATE NOCASE);`);

const count = db.prepare('SELECT COUNT(*) AS c FROM searchIndex').get().c;
console.log(`Wrote ${out}`);
console.log(`searchIndex rows: ${count}`);
db.close();
