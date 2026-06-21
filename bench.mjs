// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// M6 benchmark — naive full-scan fuzzy search vs. the LIKE-subsequence
// pre-filtered two-stage search, on a large (~50k-symbol) synthetic docset.
//
// Goals (SPEC §11 M6 / §5 Performance note):
//   1. Confirm the pre-filter produces IDENTICAL result sets to the naive scan
//      (same rows, same order) — it must not change ranking.
//   2. Show the pre-filter is faster at 50k by feeding far fewer rows to the
//      expensive `zealScore` UDF.
//
// Uses native node:sqlite (the same C library sqlite-wasm compiles to WASM); the
// per-row UDF cost is lower here than across the WASM boundary, but the *ratio*
// — naive scans every row, prefilter scores only candidates — is what M6 buys,
// and that ratio is identical in both engines.
//
//   Usage: node bench.mjs            (builds bench.dsidx if missing, then runs)

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, rmSync } from 'node:fs';
import { scoreFunction } from './fuzzy.mjs';
import { likeSubsequence } from './web/search.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DB_PATH = join(here, 'bench.dsidx');
const TARGET_ROWS = 50000;

// ── Query templates (mirror search.mjs; node:sqlite uses prepare/.all) ───────
const NAIVE_SQL =
    `SELECT name, type, path, zealScore(?, name) AS score
       FROM searchIndex WHERE score > 0 ORDER BY score DESC LIMIT 1000`;

const PREFILTER_SQL =
    `SELECT name, type, path, zealScore(?, name) AS score
       FROM searchIndex
      WHERE name LIKE ? ESCAPE '\\' AND score > 0
      ORDER BY score DESC LIMIT 1000`;

// Counts only — how many rows the LIKE pre-filter admits as candidates (i.e.
// how many rows zealScore actually runs over in the prefiltered path).
const CANDIDATES_SQL =
    `SELECT COUNT(*) AS c FROM searchIndex WHERE name LIKE ? ESCAPE '\\'`;

// ── Build a ~50k-symbol synthetic .dsidx (pattern from make-docset.mjs) ──────
function buildIndex() {
    rmSync(DB_PATH, { force: true });
    const db = new DatabaseSync(DB_PATH);
    db.exec(`CREATE TABLE searchIndex(
        id INTEGER PRIMARY KEY, name TEXT, type TEXT, path TEXT, fragment TEXT);`);

    // A combinatorial spread that exercises camelCase, ::, ., /, _ boundaries —
    // the cases zealScore's bonuses care about — scaled to ~50k unique names.
    const modules = ['core', 'net', 'fs', 'http', 'crypto', 'stream', 'util',
        'os', 'gfx', 'db', 'audio', 'video', 'mem', 'proc', 'sys'];
    const verbs = ['get', 'set', 'create', 'destroy', 'update', 'parse', 'format',
        'encode', 'decode', 'flush', 'open', 'close', 'read', 'write', 'seek',
        'alloc', 'free', 'lock', 'wait', 'poll'];
    const nouns = ['Buffer', 'Handle', 'Context', 'Session', 'Request', 'Response',
        'Stream', 'Path', 'Token', 'Index', 'Cache', 'Pool', 'Queue', 'Worker',
        'Channel', 'Socket', 'Frame', 'Packet'];

    // A variant suffix dimension multiplies the combos up to ~50k while keeping
    // every name unique and realistic (e.g. an overload/arity family).
    const variants = ['', 'Ex', 'V2', 'Async', 'Impl'];

    const insert = db.prepare(
        'INSERT INTO searchIndex(name, type, path, fragment) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    let n = 0;
    outer:
    for (const m of modules) {
        for (const v of verbs) {
            for (const noun of nouns) {
                for (const s of variants) {
                    // Two name shapes per combo (camelCase :: and snake .), like the
                    // spike generator, doubling the row count and boundary mix.
                    const camel = `${v}${noun}${s}`;
                    const snake = `${v}_${noun.toLowerCase()}${s ? '_' + s.toLowerCase() : ''}`;
                    insert.run(`${m}::${camel}`, 'Method', `${m}/${camel}.html`, null);
                    insert.run(`${m}.${snake}`, 'Function', `${m}/${snake}.html`, null);
                    n += 2;
                    if (n >= TARGET_ROWS) break outer;
                }
            }
        }
    }
    db.exec('COMMIT');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_name ON searchIndex (name COLLATE NOCASE);`);
    const count = db.prepare('SELECT COUNT(*) AS c FROM searchIndex').get().c;
    db.close();
    return count;
}

// ── Setup ────────────────────────────────────────────────────────────────────
let built = false;
if (!existsSync(DB_PATH)) {
    process.stdout.write(`building ${TARGET_ROWS}-row bench.dsidx … `);
    const c = buildIndex();
    console.log(`done (${c} rows)`);
    built = true;
}

const db = new DatabaseSync(DB_PATH, { readOnly: true });
db.function('zealScore', { deterministic: true }, (needle, name) =>
    scoreFunction(needle, name));

const total = db.prepare('SELECT COUNT(*) AS c FROM searchIndex').get().c;
if (!built) console.log(`loaded bench.dsidx (${total} rows)`);
console.log();

// ── Helpers ──────────────────────────────────────────────────────────────────
function timeIt(fn, iterations = 5) {
    let rows;
    let best = Infinity;
    for (let i = 0; i < iterations; ++i) {
        const t0 = process.hrtime.bigint();
        rows = fn();
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        if (ms < best) best = ms;
    }
    return { rows, ms: best }; // report best-of to reduce GC noise
}

// Identity check: same length, and same (name, score) sequence in order.
function sameResults(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) {
        if (a[i].name !== b[i].name) return false;
        // Scores are doubles produced by the identical UDF; require exact equality
        // (Infinity included). ORDER BY score DESC must also agree row-for-row.
        if (!Object.is(a[i].score, b[i].score)) return false;
    }
    return true;
}

// ── Representative queries: short prefix, mid, long, and a guaranteed no-match ─
const queries = [
    ['short prefix', 'ge'],
    ['mid',          'getbuf'],
    ['long',         'createcontext'],
    ['camel/sep',    'netGetBuf'],
    ['no-match',     'zzqxv'],
];

const naiveStmt = db.prepare(NAIVE_SQL);
const preStmt = db.prepare(PREFILTER_SQL);
const candStmt = db.prepare(CANDIDATES_SQL);

console.log(`benchmark: ${total} symbols · naive full scan vs LIKE-subsequence prefilter`);
console.log(`(zealScore runs over ALL rows in naive, only CANDIDATES in prefilter)\n`);

const header =
    'query'.padEnd(14) + 'hits'.padStart(6) + 'cand'.padStart(8) +
    'naive ms'.padStart(11) + 'pre ms'.padStart(10) + 'speedup'.padStart(9) + '  same?';
console.log(header);
console.log('-'.repeat(header.length));

let allIdentical = true;
for (const [label, q] of queries) {
    const pattern = likeSubsequence(q);
    const cand = candStmt.get(pattern).c;

    // Positional `?` bind order = order in SQL text: NAIVE_SQL's only `?` is the
    // needle; PREFILTER_SQL's first `?` is the needle (SELECT), second is the
    // LIKE pattern (WHERE).
    const naive = timeIt(() => naiveStmt.all(q));
    const pre = timeIt(() => preStmt.all(q, pattern));

    const identical = sameResults(naive.rows, pre.rows);
    if (!identical) allIdentical = false;

    const speedup = pre.ms > 0 ? (naive.ms / pre.ms) : Infinity;
    console.log(
        label.padEnd(14) +
        String(naive.rows.length).padStart(6) +
        String(cand).padStart(8) +
        naive.ms.toFixed(2).padStart(11) +
        pre.ms.toFixed(2).padStart(10) +
        (speedup.toFixed(2) + '×').padStart(9) +
        '  ' + (identical ? 'yes' : 'NO ❌'));
}

console.log();
console.log(`row scan: naive feeds zealScore ${total} rows/query; ` +
    `prefilter feeds only the LIKE candidates (see 'cand').`);

if (allIdentical) {
    console.log('\nOK — prefilter results are byte-identical to the naive scan for every query.');
} else {
    console.error('\nFAIL — prefilter diverged from naive scan. Results NOT preserved.');
    db.close();
    process.exit(1);
}
db.close();
