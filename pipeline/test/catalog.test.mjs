// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { emptyCatalog, upsertVersion, removeVersion } from '../catalog.mjs';

const recipe = { doc: 'django', name: 'Django', color: '#092e20', icon: 'Dj' };
const entry = (version, release = version + '.0') => ({
  id: `django@${version}`, version, release, url: `u/${version}`, size: 1, sha256: 'x', published: 't', docdbFormat: 1,
});

const empty = emptyCatalog();
assert.deepEqual(empty, { format: 1, generated: null, docs: [] });

let c = emptyCatalog();
c = upsertVersion(c, recipe, entry('5.1'));
c = upsertVersion(c, recipe, entry('5.10'));
c = upsertVersion(c, recipe, entry('5.9'));
assert.equal(c.docs.length, 1);
assert.deepEqual(
  { doc: c.docs[0].doc, name: c.docs[0].name, color: c.docs[0].color, icon: c.docs[0].icon },
  recipe,
);
assert.deepEqual(c.docs[0].versions.map((v) => v.version), ['5.10', '5.9', '5.1']);
assert.ok(!Number.isNaN(Date.parse(c.generated)));

c = upsertVersion(c, recipe, entry('5.9', '5.9.7'));
assert.equal(c.docs[0].versions.length, 3);
assert.equal(c.docs[0].versions.find((v) => v.version === '5.9').release, '5.9.7');

c = removeVersion(c, 'django', '5.10');
assert.deepEqual(c.docs[0].versions.map((v) => v.version), ['5.9', '5.1']);
c = removeVersion(c, 'django', 'nope');
assert.equal(c.docs[0].versions.length, 2);
c = removeVersion(c, 'django', '5.9');
c = removeVersion(c, 'django', '5.1');
assert.equal(c.docs.length, 0);

// An injected clock stamps `generated`.
const t1 = new Date('2026-01-02T03:04:05Z'), t2 = new Date('2026-02-03T04:05:06Z');
c = upsertVersion(emptyCatalog(), recipe, entry('5.1'), t1);
assert.equal(c.generated, t1.toISOString());
c = removeVersion(c, 'django', '5.1', t2);
assert.equal(c.generated, t2.toISOString());

// docs.json recipes
const recipes = JSON.parse(readFileSync(new URL('../docs.json', import.meta.url), 'utf8'));
const ids = ['htmx', 'django-crispy-forms', 'celery', 'click', 'python', 'django', 'javascript', 'bash', 'lua', 'redis', 'go', 'rust', 'postgresql'];
assert.deepEqual(recipes.map((r) => r.doc).sort(), [...ids].sort());
for (const r of recipes) {
  for (const k of ['doc', 'name', 'devdocs', 'series', 'keep', 'color', 'icon']) assert.ok(r[k] !== undefined && r[k] !== '', `${r.doc}.${k}`);
  assert.ok(['major', 'minor', 'none'].includes(r.series), `${r.doc} series`);
  assert.ok(Number.isInteger(r.keep) && r.keep > 0, `${r.doc} keep`);
  assert.ok(r.eol === null || typeof r.eol === 'string', `${r.doc} eol`);
  assert.match(r.color, /^#[0-9a-f]{6}$/i, `${r.doc} color`);
  assert.ok(r.icon.length <= 2, `${r.doc} icon`);
  // Optional shell command run in the DevDocs checkout before generate.
  assert.ok(r.prepare === undefined || (typeof r.prepare === 'string' && r.prepare.trim() !== ''), `${r.doc} prepare`);
}
assert.equal(recipes.find((r) => r.doc === 'javascript').series, 'none');
// go: DevDocs' scraper reads a local godoc on :6060, which prepare starts
// detached with its stdio redirected (so the prepare shell can exit).
const goPrep = recipes.find((r) => r.doc === 'go').prepare;
assert.match(goPrep, /go install golang\.org\/x\/tools\/cmd\/godoc@latest/);
assert.match(goPrep, /nohup setsid "\$GODOC" -http=:6060 <\/dev\/null >\S+ 2>&1 &/);
assert.match(goPrep, /curl -sf http:\/\/localhost:6060\/pkg\//);
assert.match(goPrep, /seq 1 120/);
assert.equal(recipes.find((r) => r.doc === 'django-crispy-forms').overlay, true);
assert.equal(new Set(recipes.map((r) => r.doc)).size, recipes.length);

console.log('catalog.test.mjs: ok');
