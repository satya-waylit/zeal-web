// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Correctness oracle for fuzzy.mjs. Each assertion pins a documented property of
// the fzy scoring algorithm (exact match ⇒ +∞, prefer consecutive runs, reward
// word/path/camelCase boundaries, etc.), following fzy's own MIT-licensed test
// suite (https://github.com/jhawthorn/fzy, test/test_properties.c & test_match.c).
// If this passes, fuzzy.mjs reproduces fzy's reference behaviour.

import { score } from './fuzzy.mjs';

let pass = 0, fail = 0;
const INF = Infinity, NINF = -Infinity;

function check(name, cond) {
    if (cond) { pass++; }
    else { fail++; console.error(`  ✗ FAIL: ${name}`); }
}
const eq = (name, a, b) => check(`${name} (${a} === ${b})`, a === b);
const gt = (name, a, b) => check(`${name} (${a} > ${b})`, a > b);

// scoreP: get score + positions
function scoreP(n, h) {
    const positions = [];
    const s = score(n, h, positions);
    return { s, positions };
}

// --- testEmptyStrings / testNegativeInfinityScenarios ---
eq('empty needle', score('', 'test'), NINF);
eq('empty haystack', score('test', ''), NINF);
eq('both empty', score('', ''), NINF);

// --- testExactMatch ---
{
    const a = score('test', 'test');
    const b = score('test', 'prefix_test');
    const c = score('test', 'prefix_middle_test');
    gt('exact>0 start', a, 0); gt('exact>0 middle', b, 0); gt('exact>0 end', c, 0);
    gt('start>middle', a, b); gt('middle>end', b, c);
}

// --- testExactMatchAtWordBoundary ---
gt('word-boundary>middle',
    score('trim', 'Publisher.prototype.toTrim'),
    score('trim', 'sometrimword'));

// --- testFuzzyMatch / testConsecutiveBonus ---
gt('fuzzy>0', score('abc', 'aXbXc'), 0);
gt('consecutive>fuzzy', score('abc', 'abc'), score('abc', 'aXbXc'));
gt('consecutive>gaps', score('abc', 'abc'), score('abc', 'axbxc'));

// --- testPositionsFuzzy ---
{
    const { s, positions } = scoreP('abc', 'aXbXc');
    gt('posfuzzy>0', s, 0);
    eq('posfuzzy len', positions.length, 3);
    eq('posfuzzy[0]', positions[0], 0);
    eq('posfuzzy[1]', positions[1], 2);
    eq('posfuzzy[2]', positions[2], 4);
}

// --- testPositionsExact ---
{
    const { positions } = scoreP('test', 'prefix_test');
    eq('posexact len', positions.length, 4);
    eq('posexact', positions.join(','), '7,8,9,10');
}

// --- testCamelCase ---
{
    const { positions } = scoreP('path', 'HasPermissionForPath');
    eq('camel len', positions.length, 4);
    eq('camel pos', positions.join(','), '16,17,18,19');
}

// --- testUnicode ---
gt('unicode same', score('café', 'café'), 0);
gt('unicode case', score('café', 'CAFÉ'), 0);

// --- testPubTrimIssue ---
{
    const { positions } = scoreP('pubtrim', 'Publisher.prototype.toTrim');
    eq('pubtrim len', positions.length, 7);
    eq('pubtrim[0..2]', positions.slice(0, 3).join(','), '0,1,2');
    check('pubtrim trim in toTrim', positions[3] >= 20);
}

// --- testPubProtIssue ---
{
    const { positions } = scoreP('pubprot', 'Publisher.prototype.fieldsToTrim');
    eq('pubprot len', positions.length, 7);
    eq('pubprot[0..2]', positions.slice(0, 3).join(','), '0,1,2');
    check('pubprot prot in prototype', positions[3] >= 10 && positions[3] <= 14);
    check('pubprot prot end', positions[6] >= 10 && positions[6] <= 14);
}

// --- testNoMatch ---
eq('no match', score('xyz', 'abc'), NINF);

// --- testScoreOrdering ---
{
    const a = score('array', 'Array');
    const b = score('array', 'ArrayList');
    const c = score('array', 'someArrayMethod');
    gt('order a>b', a, b); gt('order b>c', b, c);
}

// --- testSingleCharacter ---
gt('single>0', score('a', 'abc'), 0);
eq('single exact', score('a', 'a'), INF);
eq('single nomatch', score('z', 'abc'), NINF);
eq('single hay short', score('ab', 'a'), NINF);

// --- testNeedleLongerThanHaystack ---
eq('needle longer', score('longstring', 'short'), NINF);

// --- testEqualLengthNonMatching ---
eq('equal-len nomatch', score('abcd', 'efgh'), NINF);
eq('equal-len ci match', score('test', 'TEST'), INF);

// --- testSpecialCharacters ---
{
    const { s, positions } = scoreP('a-b', 'foo-a-bar-b');
    gt('special>0', s, 0);
    eq('special len', positions.length, 3);
    gt('underscore>0', score('ab', 'a_b'), 0);
    gt('space>0', score('ab', 'a b'), 0);
}

// --- testMaxLength ---
eq('maxlen unequal', score('a'.repeat(1025), 'a'.repeat(1026)), NINF);
eq('maxlen equal at limit', score('a'.repeat(1024), 'a'.repeat(1024)), INF);

// --- bonus ordering: slash > word > dot ---
gt('slash>underscore', score('test', 'path/test'), score('test', 'path_test'));
gt('backslash>underscore', score('test', 'path\\test'), score('test', 'path_test'));
gt('colon>none', score('method', 'Class:method'), score('method', 'Classmethod'));
gt('dot>none', score('ext', 'file.ext'), score('ext', 'fileext'));
{
    const slash = score('t', 'a/t');
    const underscore = score('t', 'a_t');
    const dash = score('t', 'a-t');
    const space = score('t', 'a t');
    const dot = score('t', 'a.t');
    gt('slash>underscore2', slash, underscore);
    gt('slash>dot', slash, dot);
    gt('underscore>dot', underscore, dot);
    gt('dash>dot', dash, dot);
    gt('space>dot', space, dot);
}

// --- testManyGapsNegativeScore ---
{
    const haystack = 'a' + 'x'.repeat(50) + 'b' + 'x'.repeat(50) + 'c';
    const s = score('abc', haystack);
    check('many gaps < 0', s < 0);
    gt('many gaps > -inf', s, NINF);
}

// --- testPositionsClearedOnNoMatch ---
{
    const positions = [1, 2, 3];
    const s = score('xyz', 'abc', positions);
    eq('cleared score', s, NINF);
    eq('cleared len', positions.length, 0);
}

// --- testPositionsForInfinityScore ---
{
    const { s, positions } = scoreP('test', 'test');
    eq('inf score', s, INF);
    eq('inf positions', positions.join(','), '0,1,2,3');
}

// --- testInfinityForEqualLengthMatch ---
eq('inf ci 1', score('TeSt', 'test'), INF);
eq('inf ci 2', score('TEST', 'test'), INF);

// --- testSpaceHandling ---
{
    const { s, positions } = scoreP('a b', 'a b');
    eq('space exact', s, INF);
    eq('space positions', positions.join(','), '0,1,2');
    eq('space!=underscore', score('a b', 'a_b'), NINF);
    gt('after-space bonus', score('b', 'a b'), score('b', 'ab'));
    gt('fuzzy space>0', score('a c', 'a b c'), 0);
    const { positions: p2 } = scoreP('a c', 'a b c');
    eq('fuzzy space positions', p2.join(','), '0,1,4');
    eq('space!=nonspace', score('a b', 'abc'), NINF);
}

// --- testBacktrackingPrefixConflict ---
{
    const { positions } = scoreP('string', 'str::to_string');
    eq('backtrack prefix', positions.join(','), '8,9,10,11,12,13');
}

// --- testBacktrackingWordBoundaryWins ---
{
    const { positions } = scoreP('string', 'Static String');
    eq('backtrack word boundary', positions.join(','), '7,8,9,10,11,12');
}

console.log(`\nfuzzy.mjs vs. fzy reference properties:  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
