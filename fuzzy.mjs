// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// `zealScore(needle, name)` — a JavaScript implementation of the fzy
// fuzzy-matching algorithm, derived from fzy's reference C implementation,
// which is MIT-licensed:
//
//   fzy — Copyright (c) 2014 John Hawthorn — MIT License
//   https://github.com/jhawthorn/fzy  (src/match.c, src/match.h)
//
// The scoring constants and the dynamic-programming recurrence below are fzy's;
// the SQLite UDF wrapper and the UTF-16 per-code-unit case folding are this
// project's own. A `.dsidx` search index is otherwise plain core SQL, so
// providing this one scalar function is all that's needed to run the docset
// search query unmodified in sqlite-wasm (and in node:sqlite). The UDF keeps
// the name `zealScore` only so the SQL text reads identically on either engine.

const SCORE_GAP_LEADING = -0.005;
const SCORE_GAP_TRAILING = -0.005;
const SCORE_GAP_INNER = -0.01;
const SCORE_MATCH_CONSECUTIVE = 1.0;
const SCORE_MATCH_SLASH = 0.9;
const SCORE_MATCH_WORD = 0.8;
const SCORE_MATCH_CAPITAL = 0.7;
const SCORE_MATCH_DOT = 0.6;
const FZY_MAX_LEN = 1024;

const SCORE_MIN = -Infinity;
const SCORE_MAX = Infinity;

// fzy folds case with C's tolower() (byte-wise). We fold per UTF-16 code unit
// instead, which is exact for ASCII/Latin-1 (the overwhelming majority of
// docset symbol names) and correct for BMP Unicode letters such as É/é. Full
// Unicode special-casing (e.g. Turkish İ, ß) is the one documented divergence;
// it does not occur in practice for programming-symbol indexes.
function lowerUnit(code) {
    return String.fromCharCode(code).toLowerCase().charCodeAt(0);
}

function isUpperChar(ch) {
    return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function isLowerChar(ch) {
    return ch !== ch.toUpperCase() && ch === ch.toLowerCase();
}

function precomputeBonus(haystack, matchBonus) {
    // Initialise to '/' so the first character always receives the highest
    // boundary bonus (SCORE_MATCH_SLASH) — fzy's path-component design, which
    // strongly rewards prefix matches.
    let lastCh = '/';
    for (let i = 0; i < haystack.length; ++i) {
        const ch = haystack[i];

        if (lastCh === '/' || lastCh === '\\') {
            matchBonus[i] = SCORE_MATCH_SLASH;
        } else if (lastCh === '-' || lastCh === '_' || lastCh === ' ') {
            matchBonus[i] = SCORE_MATCH_WORD;
        } else if (lastCh === '.' || lastCh === ':') {
            matchBonus[i] = SCORE_MATCH_DOT;
        } else if (isLowerChar(lastCh) && isUpperChar(ch)) {
            matchBonus[i] = SCORE_MATCH_CAPITAL;
        } else {
            matchBonus[i] = 0.0;
        }

        lastCh = ch;
    }
}

// Pre-filter: do all needle chars appear in order (case-insensitive)?
function hasMatch(needle, haystack) {
    let haystackPos = 0;
    const haystackLen = haystack.length;

    for (let i = 0; i < needle.length; ++i) {
        const needleCh = needle[i].toLowerCase();
        let found = false;

        while (haystackPos < haystackLen) {
            if (haystack[haystackPos].toLowerCase() === needleCh) {
                found = true;
                ++haystackPos;
                break;
            }
            ++haystackPos;
        }

        if (!found) {
            return false;
        }
    }

    return true;
}

export function computeScore(needle, haystack, positions) {
    const needleLen = needle.length;
    const haystackLen = haystack.length;

    if (needleLen === 0 || haystackLen === 0 || needleLen > haystackLen) {
        if (positions) positions.length = 0;
        return SCORE_MIN;
    }

    if (needleLen === haystackLen) {
        // Equal-length strings match (=> +inf) only if case-insensitively equal.
        if (needle.toLowerCase() === haystack.toLowerCase()) {
            if (positions) {
                positions.length = needleLen;
                for (let i = 0; i < needleLen; ++i) positions[i] = i;
            }
            return SCORE_MAX;
        }
        if (positions) positions.length = 0;
        return SCORE_MIN;
    }

    if (haystackLen > FZY_MAX_LEN || needleLen > FZY_MAX_LEN) {
        if (positions) positions.length = 0;
        return SCORE_MIN;
    }

    const matchBonus = new Float64Array(haystackLen);
    precomputeBonus(haystack, matchBonus);

    const cells = needleLen * haystackLen;
    const D = new Float64Array(cells); // best score ending in a match at (i, j)
    const M = new Float64Array(cells); // best score for needle[0..i] over haystack[0..j]

    // Lower the haystack once.
    const hsLower = new Int32Array(haystackLen);
    for (let j = 0; j < haystackLen; ++j) {
        hsLower[j] = lowerUnit(haystack.charCodeAt(j));
    }

    const idx = (i, j) => i * haystackLen + j;

    for (let i = 0; i < needleLen; ++i) {
        let prevScore = SCORE_MIN;
        const gapScore = (i === needleLen - 1) ? SCORE_GAP_TRAILING : SCORE_GAP_INNER;
        const needleCh = lowerUnit(needle.charCodeAt(i));

        for (let j = 0; j < haystackLen; ++j) {
            if (needleCh === hsLower[j]) {
                let s = SCORE_MIN;

                if (i === 0) {
                    s = (j * SCORE_GAP_LEADING) + matchBonus[j];
                } else if (j > 0) {
                    const prevM = M[idx(i - 1, j - 1)];
                    const prevD = D[idx(i - 1, j - 1)];
                    s = Math.max(prevM + matchBonus[j], prevD + SCORE_MATCH_CONSECUTIVE);
                }

                D[idx(i, j)] = s;
                prevScore = Math.max(s, prevScore + gapScore);
                M[idx(i, j)] = prevScore;
            } else {
                D[idx(i, j)] = SCORE_MIN;
                prevScore = prevScore + gapScore;
                M[idx(i, j)] = prevScore;
            }
        }
    }

    const result = M[idx(needleLen - 1, haystackLen - 1)];

    if (positions && result !== SCORE_MIN) {
        positions.length = needleLen;
        let matchRequired = false;
        let j = haystackLen - 1;

        for (let i = needleLen - 1; i >= 0; --i) {
            for (; j >= 0; --j) {
                const dij = D[idx(i, j)];
                if (dij !== SCORE_MIN && (matchRequired || dij === M[idx(i, j)])) {
                    matchRequired = (i > 0 && j > 0
                        && dij === D[idx(i - 1, j - 1)] + SCORE_MATCH_CONSECUTIVE);
                    positions[i] = j;
                    --j;
                    break;
                }
            }
        }
    }

    return result;
}

// Convenience wrapper with the hasMatch pre-filter (fzy's match() guards the
// same way: score only when the needle is a subsequence of the haystack).
export function score(needle, haystack, positions) {
    if (needle && haystack && hasMatch(needle, haystack)) {
        return computeScore(needle, haystack, positions);
    }
    if (positions) positions.length = 0;
    return SCORE_MIN;
}

// The SQLite UDF entry point: scalar (needle, name) -> score.
export function scoreFunction(needle, haystack) {
    return score(needle ?? '', haystack ?? '', null);
}
