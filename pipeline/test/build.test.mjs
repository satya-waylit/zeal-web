// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for build.mjs run() with an in-memory store and a fake scraper.
//   node pipeline/test/build.test.mjs

import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../build.mjs';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error('  ✗', m); } };
console.log('build.test');

const fixture = fileURLToPath(new URL('./fixtures/devdocs/click', import.meta.url));
const mem = () => {
  const m = new Map(); const puts = [];
  return { m, puts,
    async getJson(k) { return m.has(k) ? JSON.parse(m.get(k).bytes) : null; },
    async put(k, bytes, ct, cc) { m.set(k, { bytes: typeof bytes === 'string' ? bytes : Buffer.from(bytes), ct, cc }); puts.push(k); } };
};
const recipe = (doc, extra = {}) => ({ doc, name: doc, devdocs: doc, series: 'major', keep: 3, eol: null, color: '#336699', icon: 'c', ...extra });
const scraperFor = (release, drop) => async () => {
  const d = await mkdtemp(join(tmpdir(), 'zeal-fake-'));
  await cp(fixture, d, { recursive: true });
  if (release) { const mp = join(d, 'meta.json'); await writeFile(mp, JSON.stringify({ ...JSON.parse(await readFile(mp, 'utf8')), release })); }
  if (drop) { const mp = join(d, 'meta.json'); const m = JSON.parse(await readFile(mp, 'utf8')); delete m.release; await writeFile(mp, JSON.stringify(m)); }
  return d;
};
const arch = mem();
const base = { archiveStore: arch, devdocs: '/nonexistent', log: () => {}, fetchEol: async () => [], now: new Date('2026-12-06T00:00:00Z') };

// 1. first run -> new
const store = mem();
let r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor() });
ok(r.exitCode === 0 && r.results[0].action === 'new', 'first run is new');
const cat = await store.getJson('catalog.json');
const e = cat.docs[0].versions[0];
ok(e.id === 'click@8' && e.version === '8' && e.release === '8.1.7', 'catalog has click@8');
ok(e.url === 'docs/click/8/click@8-8.1.7-f1.docdb' && store.m.has(e.url), 'docdb key');
ok(/^[0-9a-f]{64}$/.test(e.sha256) && e.size === store.m.get(e.url).bytes.length && e.docdbFormat >= 1 && e.published, 'entry fields');
ok(store.m.get(e.url).cc.includes('immutable') && store.m.get('catalog.json').cc === 'no-cache', 'cache-control');
ok(arch.m.has('archive/click/8/8.1.7.tar.gz') && !store.m.has('archive/click/8/8.1.7.tar.gz'), 'archive in private store only');
ok(store.puts.at(-1) === 'catalog.json', 'catalog uploaded last');

// 2. same release -> skip, no uploads
store.puts.length = 0;
r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor() });
ok(r.results[0].action === 'skip' && store.puts.length === 0, 'second run skips with no uploads');

// 3. release bump -> republish under new file name
r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor('8.2.0') });
ok(r.results[0].action === 'republish', 'bumped release republishes');
ok(store.m.has('docs/click/8/click@8-8.2.0-f1.docdb') && arch.m.has('archive/click/8/8.2.0.tar.gz'), 'republish keys');

// 4. one failing doc
const s2 = mem();
r = await run({ ...base, store: s2, recipes: [recipe('bad'), recipe('click')],
  runScraper: async (rc) => { if (rc.doc === 'bad') throw new Error('boom'); return scraperFor()(); } });
ok(r.exitCode === 0 && r.results[0].error === 'boom' && r.results[1].action === 'new', 'one failure does not block others');
// 5. all failing -> non-zero
r = await run({ ...base, store: mem(), recipes: [recipe('bad')], runScraper: async () => { throw new Error('x'); } });
ok(r.exitCode === 1, 'all failed -> exit 1');
// 6. prune drops from catalog, keeps files
const s3 = mem();
for (const rel of ['1.0', '2.0', '3.0']) await run({ ...base, store: s3, recipes: [recipe('click', { keep: 2 })], runScraper: scraperFor(rel) });
const c3 = await s3.getJson('catalog.json');
ok(c3.docs[0].versions.map((v) => v.version).join() === '3,2', 'oldest version pruned from catalog');
ok([...s3.m.keys()].some((k) => k.startsWith('docs/click/1/')), 'pruned file stays in bucket');

// 7. format bump, same release -> republish under a new key
const s4 = mem();
await run({ ...base, store: s4, recipes: [recipe('click')], runScraper: scraperFor(), docdbFormat: 1 });
r = await run({ ...base, store: s4, recipes: [recipe('click')], runScraper: scraperFor(), docdbFormat: 2 });
ok(r.results[0].action === 'republish' && s4.m.has('docs/click/8/click@8-8.1.7-f1.docdb') && s4.m.has('docs/click/8/click@8-8.1.7-f2.docdb'), 'format bump gets a new key');

// 8. no release: major recipe fails, none recipe hashes content
const s5 = mem();
r = await run({ ...base, store: s5, recipes: [recipe('click'), recipe('nr', { series: 'none' })], runScraper: scraperFor(null, true) });
ok(r.results[0].error && /no release/.test(r.results[0].error) && r.exitCode === 0, 'major without release fails that doc');
const ne = (await s5.getJson('catalog.json')).docs.find((d) => d.doc === 'nr').versions[0];
ok(ne.version === 'latest' && /^[0-9a-f]{12}$/.test(ne.release), 'none series uses 12-hex content hash');
s5.puts.length = 0;
r = await run({ ...base, store: s5, recipes: [recipe('nr', { series: 'none' })], runScraper: scraperFor(null, true) });
ok(r.results[0].action === 'skip' && s5.puts.length === 0, 'unchanged content is skipped');

// 9. endoflife: failure -> empty supported set; supported cycle keeps old version
const eolRun = async (fetchEol) => {
  const st = mem();
  for (const rel of ['1.0', '2.0', '3.0']) await run({ ...base, store: st, fetchEol, recipes: [recipe('click', { keep: 2, eol: 'click' })], runScraper: scraperFor(rel) });
  return (await st.getJson('catalog.json')).docs[0].versions.map((v) => v.version).join();
};
ok(await eolRun(async () => { throw new Error('offline'); }) === '3,2', 'eol failure = no extra supported versions');
ok(await eolRun(async () => [{ cycle: '1', eol: false }]) === '3,2,1', 'supported cycle keeps older version');

// 10. scraper temp dirs are removed
let seen; await run({ ...base, store: mem(), recipes: [recipe('click')], runScraper: async () => (seen = await scraperFor()()) });
ok(!existsSync(seen), 'temp dir cleaned up');

// 11. no archive store -> skipped, still publishes
const s6 = mem(); const logs = [];
r = await run({ ...base, archiveStore: null, log: (m) => logs.push(m), store: s6, recipes: [recipe('click')], runScraper: scraperFor() });
ok(r.results[0].action === 'new' && logs.some((l) => /R2_ARCHIVE_BUCKET/.test(l)) && ![...s6.m.keys()].some((k) => k.startsWith('archive/')), 'no archive bucket skips archive');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
