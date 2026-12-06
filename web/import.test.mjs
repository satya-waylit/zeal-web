// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for import.mjs helpers that run without a browser.
//   node web/import.test.mjs

import assert from 'node:assert/strict';
import { colorForId } from './import.mjs';
import { safeColor, DEFAULT_COLOR } from './registry.mjs';

// colorForId: a #rrggbb colour (safeColor rejects anything else, which would turn
// every local import grey), deterministic per id, distinct across ids.
const ids = ['foo', 'x', 'Django', 'bash', 'lua', 'redis', 'some.docset-2'];
for (const id of ids) {
    const c = colorForId(id);
    assert.match(c, /^#[0-9a-f]{6}$/, `${id}: hex colour`);
    assert.equal(colorForId(id), c, `${id}: deterministic`);
    assert.equal(safeColor(c), c, `${id}: accepted by safeColor`);
    assert.notEqual(safeColor(c), DEFAULT_COLOR, `${id}: not the grey default`);
}
// Known values: HSL(hash % 360, 62%, 46%), cross-checked with Python's colorsys.
assert.equal(colorForId('foo'), '#beaf2d');     // hue 54
assert.equal(colorForId('x'), '#2dbe2d');       // hue 120
assert.equal(colorForId('Django'), '#be2d39');  // hue 355
assert.ok(new Set(ids.map(colorForId)).size > 1, 'ids get different colours');

console.log('import.test.mjs: ok');
