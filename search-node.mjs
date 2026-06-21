// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The core of the spike: open a real Zeal .dsidx with node:sqlite (which IS
// SQLite — the same C library that sqlite-wasm compiles to WASM), register
// `zealScore` as a user-defined function, and run Zeal's EXACT search query.
//
// This proves the whole search path ports with zero schema/query changes; the
// only ported code is the one UDF (fuzzy.mjs).
//
//   Usage: node search-node.mjs <query>   (default query: "arrmap")

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { scoreFunction } from './fuzzy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(here, 'docset.dsidx'), { readOnly: true });

// === The one piece of "porting": register zealScore as a SQL function. ===
// In Zeal this is sqlite3_create_function(...,"zealScore",...) (docset.cpp:146).
// In sqlite-wasm it's db.createFunction(...). Here it's db.function(...).
// Same idea everywhere: a scalar UDF returning a double.
db.function('zealScore', { deterministic: true }, (needle, name) =>
    scoreFunction(needle, name));

// === Zeal's EXACT fuzzy query (docset.cpp:407). ===
// Note `WHERE score > 0` references the SELECT alias `score` — a SQLite
// extension (alias visible in WHERE). sqlite-wasm is real SQLite, so it
// supports this identically.
const FUZZY_SQL =
    `SELECT name, type, path, fragment, zealScore(?, name) AS score
       FROM searchIndex
      WHERE score > 0
      ORDER BY score DESC
      LIMIT 1000`;

// Zeal's non-fuzzy fallback for short queries (docset.cpp:412).
const LIKE_SQL =
    `SELECT name, type, path, fragment, -length(name) AS score
       FROM searchIndex
      WHERE (name LIKE ? ESCAPE '\\')
      ORDER BY score DESC
      LIMIT 1000`;

// Zeal's per-type counts (docset.cpp:565).
const COUNT_SQL = `SELECT type, COUNT(*) AS c FROM searchIndex GROUP BY type ORDER BY c DESC`;

function bench(label, fn) {
    const t0 = process.hrtime.bigint();
    const rows = fn();
    const t1 = process.hrtime.bigint();
    const ms = Number(t1 - t0) / 1e6;
    return { rows, ms };
}

const query = process.argv[2] ?? 'arrmap';
const total = db.prepare('SELECT COUNT(*) AS c FROM searchIndex').get().c;

console.log(`docset.dsidx: ${total} symbols`);
console.log(`query: "${query}"\n`);

// --- Fuzzy search (the zealScore path) ---
const fuzzy = bench('fuzzy', () => db.prepare(FUZZY_SQL).all(query));
console.log(`fuzzy search via zealScore()  — ${fuzzy.ms.toFixed(2)} ms, ${fuzzy.rows.length} hits`);
for (const r of fuzzy.rows.slice(0, 10)) {
    console.log(`   ${r.score === Infinity ? '  ∞ ' : r.score.toFixed(3).padStart(5)}  ${r.name}`);
}

// --- LIKE fallback ---
const likeArg = query.replace(/([%_\\])/g, '\\$1');
const like = bench('like', () => db.prepare(LIKE_SQL).all(`%${likeArg}%`));
console.log(`\nLIKE fallback                 — ${like.ms.toFixed(2)} ms, ${like.rows.length} hits`);
for (const r of like.rows.slice(0, 5)) {
    console.log(`   ${r.name}`);
}

// --- COUNT/GROUP BY ---
const counts = db.prepare(COUNT_SQL).all();
console.log(`\nsymbol counts by type:`);
for (const c of counts) console.log(`   ${String(c.c).padStart(5)}  ${c.type}`);

db.close();
