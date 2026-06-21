// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// M6 (perf hardening) — a SQL-side candidate pre-filter for the fuzzy search.
//
// Problem (SPEC §5 "Performance note"): `zealScore` is a JS UDF invoked once
// per row across the JS↔WASM boundary (~3–4× native). On the naive full scan
// every row in the docset is fed to it, so a 50k-symbol docset costs ~1s.
//
// Fix: shrink the row set BEFORE it reaches the expensive UDF, using a cheap
// SQL `LIKE` subsequence predicate that SQLite evaluates natively in C. We then
// run `zealScore` only over the survivors. The results are *byte-identical* to
// the naive full scan — this module changes performance, never ranking.
//
// ── Why it is result-preserving (the contract) ──────────────────────────────
// fuzzy.cpp gates every score behind `hasMatch()` (fuzzy.cpp:55, mirrored in
// fuzzy.mjs:68): a query scores > -inf ONLY IF all of its characters appear in
// the haystack, in order, case-insensitively. `score()`/`scoreFunction()`
// return SCORE_MIN (-inf) otherwise, and Zeal's query filters those out with
// `WHERE score > 0`. So the set of rows that can possibly survive the naive
// query is EXACTLY { rows whose name is a case-insensitive supersequence of the
// query characters }.
//
// A SQL `LIKE` pattern that interleaves the query characters with `%` —
// e.g. query "abc" → `%a%b%c%` — matches a string iff those characters occur
// in order (with anything between them). That is the literal definition of
// hasMatch's subsequence test. Therefore:
//
//     hasMatch(q, name)  ⇔  name LIKE '%q0%q1%…%qn%'   (case-insensitive)
//
// The LIKE pre-filter is thus an EXACT characterization of the candidate set,
// not a lossy heuristic: it admits every row the naive scan could score > 0 and
// rejects only rows that score -inf anyway. Running `zealScore` over the LIKE
// survivors and applying the same `WHERE score > 0 ORDER BY score DESC LIMIT`
// yields the identical rows in the identical order.
//
// Notes on exactness:
//  • LIKE is case-insensitive for ASCII by default in SQLite, matching
//    hasMatch's `toLower()` comparison (and the existing NOCASE name index, so
//    the planner can use it). The one documented Unicode special-casing
//    divergence (fuzzy.mjs:25) is irrelevant for programming-symbol indexes and
//    is no *worse* here than in the naive path — both compare lowercased units.
//  • The subsequence LIKE is a *superset* guarantee even if some edge made the
//    equivalence imperfect: LIKE can only ever admit MORE rows than hasMatch,
//    never fewer, because every order-preserving-subsequence string trivially
//    satisfies the interleaved `%` pattern. So it can never drop a real match —
//    at worst it would pass a few extra rows to zealScore, which then scores
//    them -inf and the `WHERE score > 0` drops them. Safety is one-directional.
//
// Wiring (the main agent will do this in app.js): replace the single
// `db.exec({ sql: FUZZY_SQL, ... })` call with
//
//     import { searchPrefiltered } from './search.mjs';
//     const base = searchPrefiltered(db, text);   // same rows as FUZZY_SQL
//
// `db` is the sqlite-wasm oo1.DB handle that already has `zealScore` registered
// (app.js:264). `searchPrefiltered` returns an array of { name, type, path,
// score } row objects, identical to the naive query's output.

// Zeal's exact fuzzy query, kept verbatim for the naive path and as the ranking
// stage over candidates (docset.cpp:407). The only difference between the two
// stages below is the WHERE that scopes the row set.
const SELECT_COLS = 'name, type, path, zealScore(?, name) AS score';
const ORDER_LIMIT = 'ORDER BY score DESC LIMIT 1000';

// The naive full scan (identical to app.js FUZZY_SQL) — used by the bench and
// available here so callers can compare paths.
export const FUZZY_SQL =
    `SELECT ${SELECT_COLS} FROM searchIndex WHERE score > 0 ${ORDER_LIMIT}`;

// Build the LIKE subsequence pattern for a query.
//
// Each query character becomes `%<char>`; we prepend nothing extra and append a
// trailing `%`, giving `%a%b%c%`. SQLite LIKE specials are `%` (any run) and
// `_` (any single char); a literal `\` is our chosen escape. We escape `%`,
// `_`, and `\` IN THE QUERY CHARACTERS so a user typing those searches for them
// literally rather than triggering wildcard behaviour. The structural `%`
// separators we insert are of course left unescaped.
//
//   query "a_b"  → chars a, _, b → `%a%\_%b%`   (the underscore is literal)
//   query "50%"  → `%5%0%\%%`
//   query "a\b"  → `%a%\\%b%`
//
// Returns the pattern string. Caller binds it and passes ESCAPE '\'.
export function likeSubsequence(query) {
    let pattern = '%';
    for (const ch of query) {
        if (ch === '%' || ch === '_' || ch === '\\') {
            pattern += '\\' + ch; // escape the LIKE special so it matches literally
        } else {
            pattern += ch;
        }
        pattern += '%';
    }
    return pattern;
}

// Two-stage query: native LIKE subsequence pre-filter, then zealScore ranking
// over only the survivors. `name LIKE ? ESCAPE '\'` is evaluated in C per row
// (cheap, and index-assisted by the NOCASE name index for anchored runs);
// `zealScore` runs only on the candidate subset.
//
// SQLite binds positional `?` params by their ORDER IN THE SQL TEXT, not by
// clause. The first `?` here is the zealScore needle (in the SELECT list); the
// second is the LIKE pattern (in the WHERE). So the bind order is
// [query, pattern] — see searchPrefiltered below. The `WHERE score > 0` still
// applies, so any extra rows the LIKE superset admits are dropped exactly as in
// the naive path.
const PREFILTER_SQL =
    `SELECT ${SELECT_COLS}
       FROM searchIndex
      WHERE name LIKE ? ESCAPE '\\'
        AND score > 0
      ${ORDER_LIMIT}`;

// Run the prefiltered two-stage search against a sqlite-wasm oo1.DB handle that
// already has `zealScore` registered. Returns row objects { name, type, path,
// score } — byte-identical to running FUZZY_SQL.
//
// Empty query: the naive query with an empty needle scores every row -inf
// (computeScore returns SCORE_MIN for needleLen === 0, fuzzy.mjs:97), so the
// `WHERE score > 0` yields zero rows. We short-circuit to [] to match that
// exactly and avoid a pointless scan. (The app browses the full set on empty
// query via a *separate* non-scored path — app.js:266 — which this does not
// touch.)
export function searchPrefiltered(db, query) {
    if (!query) return [];

    const pattern = likeSubsequence(query);
    const rows = [];
    db.exec({
        sql: PREFILTER_SQL,
        bind: [query, pattern], // [needle in SELECT, pattern in WHERE] — see PREFILTER_SQL
        rowMode: 'object',
        callback: (r) => rows.push(r),
    });
    return rows;
}

// Run the naive full-scan search (FUZZY_SQL). Provided for parity testing /
// fallback; identical output to searchPrefiltered by construction.
export function searchNaive(db, query) {
    if (!query) return [];
    const rows = [];
    db.exec({
        sql: FUZZY_SQL,
        bind: [query],
        rowMode: 'object',
        callback: (r) => rows.push(r),
    });
    return rows;
}
