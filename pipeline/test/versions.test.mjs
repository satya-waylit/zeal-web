// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { seriesOf, planAction, compareVersions, prune, supportedSeries } from '../versions.mjs';

assert.equal(seriesOf('5.7.0', 'minor'), '5.7');
assert.equal(seriesOf('2.0.10', 'major'), '2');
assert.equal(seriesOf('v1.22.3', 'minor'), '1.22');
assert.equal(seriesOf('v3.1.0', 'major'), '3');
assert.equal(seriesOf('9.9.9', 'none'), 'latest');
assert.equal(seriesOf('v9.9.9', 'none'), 'latest');

assert.ok(compareVersions('5.10', '5.9') > 0);
assert.ok(compareVersions('5.9', '5.10') < 0);
assert.equal(compareVersions('5.2', '5.2'), 0);
assert.ok(compareVersions('latest', '99.9') > 0);
assert.ok(compareVersions('1', 'latest') < 0);
assert.ok(compareVersions('2', '1.9') > 0);

const pub = { id: 'django@5.2', version: '5.2', release: '5.2.1', url: 'u', size: 1, sha256: 'x', published: 't', docdbFormat: 1 };
assert.equal(planAction(undefined, { version: '5.2', release: '5.2.1', docdbFormat: 1 }), 'new');
assert.equal(planAction(pub, { version: '5.2', release: '5.2.1', docdbFormat: 1 }), 'skip');
assert.equal(planAction(pub, { version: '5.2', release: '5.2.2', docdbFormat: 1 }), 'republish');
assert.equal(planAction(pub, { version: '5.2', release: '5.2.1', docdbFormat: 2 }), 'republish');
assert.equal(planAction({ ...pub, docdbFormat: 2 }, { version: '5.2', release: '5.2.1', docdbFormat: 1 }), 'skip');

const vs = ['5.2', '5.1', '5.0', '4.2', '4.1'];
assert.deepEqual(prune(vs, { keep: 3, supported: new Set() }), { keep: ['5.2', '5.1', '5.0'], drop: ['4.2', '4.1'] });
assert.deepEqual(prune(vs, { keep: 3, supported: new Set(['4.2']) }), { keep: ['5.2', '5.1', '5.0', '4.2'], drop: ['4.1'] });
assert.deepEqual(prune(['4.1', '5.0', '4.2'], { keep: 1, supported: new Set() }), { keep: ['5.0'], drop: ['4.2', '4.1'] });
assert.deepEqual(prune(['latest'], { keep: 3, supported: new Set() }), { keep: ['latest'], drop: [] });

const today = new Date('2026-12-06');
const cycles = [
  { cycle: '5.2', eol: '2028-04-01' },
  { cycle: '4.2', eol: '2026-12-07' },
  { cycle: '4.1', eol: '2026-12-06' },
  { cycle: '3.2', eol: '2024-04-01' },
  { cycle: '9.9', eol: false },
  { cycle: '2.0', eol: true },
];
assert.deepEqual([...supportedSeries(cycles, today)].sort(), ['4.2', '5.2', '9.9']);
assert.deepEqual([...supportedSeries(cycles, '2026-12-06')].sort(), ['4.2', '5.2', '9.9']);

console.log('versions.test.mjs: ok');
