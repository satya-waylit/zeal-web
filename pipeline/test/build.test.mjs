// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Oracle for build.mjs run() with an in-memory store and a fake scraper.
//   node pipeline/test/build.test.mjs

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { run, runPrepare, defaultRunScraper, findOutputDir, inventoryMatches } from '../build.mjs';
import { openDocDb } from '../../web/docdb.mjs';
import { makeInventory } from './fixtures/make-inventory.mjs';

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
const nz = (k) => k.replace(/-[0-9a-f]{12}\.docdb$/, '.docdb');
const hasKey = (st, k) => [...st.m.keys()].some((x) => nz(x) === k);
const base = { archiveStore: arch, devdocs: '/nonexistent', log: () => {}, fetchEol: async () => [], now: new Date('2026-12-06T00:00:00Z') };

// 1. first run -> new
const store = mem();
let r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor() });
ok(r.exitCode === 0 && r.results[0].action === 'new', 'first run is new');
const cat = await store.getJson('catalog.json');
const e = cat.docs[0].versions[0];
ok(e.id === 'click@8' && e.version === '8' && e.release === '8.1.7', 'catalog has click@8');
ok(nz(e.url) === 'docs/click/8/click@8-8.1.7-f1.docdb' && e.url.endsWith(`-${e.sha256.slice(0, 12)}.docdb`) && store.m.has(e.url), 'docdb key');
ok(/^[0-9a-f]{64}$/.test(e.sha256) && e.size === store.m.get(e.url).bytes.length && e.docdbFormat >= 1 && e.published, 'entry fields');
ok(store.m.get(e.url).cc.includes('immutable') && store.m.get('catalog.json').cc === 'no-cache', 'cache-control');
ok(arch.m.has('archive/click/8/8.1.7.tar.gz') && !store.m.has('archive/click/8/8.1.7.tar.gz'), 'archive in private store only');
ok(store.puts.join() === `${e.url},catalog.json`, 'docdb uploaded, then the catalog');
ok(cat.generated === base.now.toISOString(), 'catalog generated stamped with the run clock');

// 2. same release -> skip, no uploads
store.puts.length = 0;
r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor() });
ok(r.results[0].action === 'skip' && store.puts.length === 0, 'second run skips with no uploads');

// 3. release bump -> republish under new file name
r = await run({ ...base, store, recipes: [recipe('click')], runScraper: scraperFor('8.2.0') });
ok(r.results[0].action === 'republish', 'bumped release republishes');
ok(hasKey(store, 'docs/click/8/click@8-8.2.0-f1.docdb') && arch.m.has('archive/click/8/8.2.0.tar.gz'), 'republish keys');

// 4. one failing doc
const s2 = mem();
r = await run({ ...base, store: s2, recipes: [recipe('bad'), recipe('click')],
  runScraper: async (rc) => { if (rc.doc === 'bad') throw new Error('boom'); return scraperFor()(); } });
ok(r.exitCode === 0 && r.results[0].error === 'boom' && r.results[1].action === 'new', 'one failure does not block others');
// 4b. per-doc catalog: each changed doc's catalog follows right after its own file,
// and a failure in doc 2 still leaves doc 1 in the published catalog.
const s7 = mem();
r = await run({ ...base, store: s7, recipes: [recipe('click'), recipe('other')],
  runScraper: async (rc) => { if (rc.doc === 'other') throw new Error('boom'); return scraperFor()(); } });
ok(s7.puts.map(nz).join() === 'docs/click/8/click@8-8.1.7-f1.docdb,catalog.json', 'catalog published after doc 1, nothing after failed doc 2');
ok((await s7.getJson('catalog.json')).docs.map((d) => d.doc).join() === 'click', 'doc 1 is in the published catalog');
const s8 = mem(); const order = [];
const s8put = s8.put; s8.put = async (k, ...a) => { order.push(k === 'catalog.json' ? `catalog[${(JSON.parse(a[0]).docs.map((d) => d.doc)).join('+')}]` : nz(k)); return s8put(k, ...a); };
await run({ ...base, store: s8, recipes: [recipe('click'), recipe('two', { devdocs: 'two' })], runScraper: scraperFor() });
ok(order.join() === 'docs/click/8/click@8-8.1.7-f1.docdb,catalog[click],docs/two/8/two@8-8.1.7-f1.docdb,catalog[click+two]',
  `per-doc catalog ordering (${order.join()})`);
// A job killed mid-way (doc 2 hangs, as on a timeout) has already published doc 1.
const s9 = mem(); let hung;
const hang = new Promise((res) => { hung = res; });
const pending = run({ ...base, store: s9, recipes: [recipe('click'), recipe('two', { devdocs: 'two' })],
  runScraper: async (rc) => { if (rc.doc === 'two') { hung(); return new Promise(() => {}); } return scraperFor()(); } });
await hang; void pending; // never settles; the process exits at the end of the test
const c9 = await s9.getJson('catalog.json');
ok(c9 && c9.docs.map((d) => d.doc).join() === 'click', 'doc 1 is published while doc 2 is still running');
ok(c9 && c9.docs.every((d) => d.versions.every((v) => s9.m.has(v.url))), 'catalog never points at a missing file');
// A catalog upload failure is retried with the next changed doc.
const s10 = mem(); const s10put = s10.put; let failCat = true;
s10.put = async (k, ...a) => { if (k === 'catalog.json' && failCat) { failCat = false; throw new Error('503'); } return s10put(k, ...a); };
r = await run({ ...base, store: s10, recipes: [recipe('click'), recipe('two', { devdocs: 'two' })], runScraper: scraperFor() });
ok(/catalog upload/.test(r.results[0].error) && r.results[1].action === 'new'
  && (await s10.getJson('catalog.json')).docs.map((d) => d.doc).join() === 'click,two', 'failed catalog upload retried by the next doc');

// 4c. prepare: runs in the checkout before generate; a failing prepare fails just that doc.
const co = await mkdtemp(join(tmpdir(), 'zeal-checkout-'));
runPrepare({ doc: 'p', prepare: 'echo ok > prepared.txt' }, co);
ok(existsSync(join(co, 'prepared.txt')), 'prepare runs with cwd = checkout');
runPrepare({ doc: 'p' }, co); // no prepare: no-op
let perr; try { runPrepare({ doc: 'p', prepare: 'false | true' }, co); } catch (err) { perr = err; }
ok(perr && /prepare for "p" failed/.test(perr.message), 'pipefail: a failing stage fails prepare');
const s11 = mem();
const prevFake = process.env.ZEAL_FAKE_SCRAPER; delete process.env.ZEAL_FAKE_SCRAPER;
r = await run({ ...base, devdocs: co, store: s11, recipes: [recipe('prep', { prepare: 'exit 3' }), recipe('click')],
  runScraper: async (rc, checkout) => (rc.doc === 'prep' ? defaultRunScraper(rc, checkout) : scraperFor()()) });
if (prevFake !== undefined) process.env.ZEAL_FAKE_SCRAPER = prevFake;
ok(/prepare for "prep" failed \(exit 3\)/.test(r.results[0].error ?? '') && r.results[1].action === 'new' && r.exitCode === 0,
  'failing prepare fails only that doc');
// A prepare that starts a detached server (the go recipe's godoc) must not keep
// run() waiting on it: prepare returns once its own shell exits.
const s12 = mem();
const t12 = Date.now();
r = await run({ ...base, devdocs: co, store: s12,
  recipes: [recipe('bg', { prepare: 'nohup setsid sleep 30 </dev/null >/dev/null 2>&1 & echo $! > bg.pid' })],
  runScraper: async (rc, checkout) => { runPrepare(rc, checkout); return scraperFor()(); } });
const bgPid = Number(readFileSync(join(co, 'bg.pid'), 'utf8'));
let bgAlive = false; try { process.kill(bgPid, 0); bgAlive = true; } catch { /* gone */ }
ok(r.results[0].action === 'new' && Date.now() - t12 < 10_000 && bgAlive,
  `prepare with a detached background process returns promptly (${Date.now() - t12}ms) and leaves it running`);
try { process.kill(bgPid); } catch { /* already gone */ }
// runPrepare hands the pipeline dir to the prepare (cwd is the checkout).
runPrepare({ doc: 'p', prepare: 'test -f "$ZEAL_PIPELINE_DIR/prepare/go.sh" && echo yes > pdir.txt' }, co);
ok(existsSync(join(co, 'pdir.txt')), 'prepare sees ZEAL_PIPELINE_DIR');

// prepare/go.sh: golang.org/dl names for a declared release, and clear early
// failures (before any network) when go.rb is missing or has no release.
const goSh = fileURLToPath(new URL('../prepare/go.sh', import.meta.url));
const dlName = (rel) => { try { return execFileSync('bash', [goSh, '--dl-name', rel], { encoding: 'utf8', stdio: 'pipe' }).trim(); } catch { return 'ERR'; } };
const names = Object.fromEntries(['1.20', '1.20.0', '1.20.3', '1.21', '1.21.0', '1.21.5', '1.25.1', 'v1.2', '1.x'].map((r) => [r, dlName(r)]));
ok(JSON.stringify(names) === JSON.stringify({ '1.20': 'go1.20', '1.20.0': 'go1.20', '1.20.3': 'go1.20.3', '1.21': 'go1.21.0',
  '1.21.0': 'go1.21.0', '1.21.5': 'go1.21.5', '1.25.1': 'go1.25.1', 'v1.2': 'ERR', '1.x': 'ERR' }), `go.sh dl names ${JSON.stringify(names)}`);
const goErr = (dir) => { try { execFileSync('bash', [goSh], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }); return 'OK'; } catch (e) { return `${e.status}:${e.stderr}`; } };
ok(/^1:go\.sh: lib\/docs\/scrapers\/go\.rb not found/.test(goErr(co)), 'go.sh fails clearly without go.rb');
await mkdir(join(co, 'lib/docs/scrapers'), { recursive: true });
await writeFile(join(co, 'lib/docs/scrapers/go.rb'), "class Go < UrlScraper\n  self.base_url = 'http://localhost:6060/pkg/'\nend\n");
ok(/^1:go\.sh: could not read self\.release/.test(goErr(co)), 'go.sh fails clearly when go.rb has no release');

process.env.ZEAL_FAKE_SCRAPER = fixture;
let fakeDir; try { fakeDir = await defaultRunScraper(recipe('click', { prepare: 'exit 9' }), co); } finally { if (prevFake === undefined) delete process.env.ZEAL_FAKE_SCRAPER; else process.env.ZEAL_FAKE_SCRAPER = prevFake; }
ok(fakeDir && existsSync(join(fakeDir, 'meta.json')), 'fake scraper ignores prepare');
await rm(co, { recursive: true, force: true }); if (fakeDir) await rm(fakeDir, { recursive: true, force: true });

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
ok(r.results[0].action === 'republish' && hasKey(s4, 'docs/click/8/click@8-8.1.7-f1.docdb') && hasKey(s4, 'docs/click/8/click@8-8.1.7-f2.docdb'), 'format bump gets a new key');

// 7b. content reverts A -> B -> A: every key carries its own bytes' sha prefix, so no key is reused
const sRev = mem(); const keys = []; const nonePut = sRev.put;
sRev.put = async (k, b, ...a) => { if (k.endsWith('.docdb')) keys.push([k, createHash('sha256').update(b).digest('hex')]); return nonePut(k, b, ...a); };
const withDb = (marker) => async () => {
  const d = await scraperFor(null, true)();
  const dbp = join(d, 'db.json'); const db = JSON.parse(await readFile(dbp, 'utf8'));
  db[Object.keys(db)[0]] += `<!-- ${marker} -->`; await writeFile(dbp, JSON.stringify(db)); return d;
};
for (const m of ['A', 'B', 'A']) await run({ ...base, store: sRev, recipes: [recipe('nr', { series: 'none' })], runScraper: withDb(m) });
ok(keys.length === 3 && new Set(keys.map((k) => k[0])).size === 3, 'A -> B -> A publishes three distinct keys');
ok(keys.every(([k, sha]) => k.endsWith(`-${sha.slice(0, 12)}.docdb`)), 'every key contains its own bytes sha prefix');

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

// 12. real-scraper path with an injected exec: Failed!, stale-only, fresh
{
  const mkCheckout = async () => { const c = await mkdtemp(join(tmpdir(), 'zeal-co-')); await mkdir(join(c, 'public', 'docs'), { recursive: true }); return c; };
  const writeOut = async (c, name) => { const d = join(c, 'public', 'docs', name); await cp(fixture, d, { recursive: true }); return d; };
  const prev = process.env.ZEAL_FAKE_SCRAPER; delete process.env.ZEAL_FAKE_SCRAPER;
  try {
    const rc = recipe('click');
    // Failed! with exit 0 -> fails, even though a stale dir exists
    let c = await mkCheckout(); await writeOut(c, 'click');
    let err; try { await defaultRunScraper(rc, c, { exec: () => 'Failed!\n' }); } catch (e) { err = e; }
    ok(err && /Failed!/.test(err.message), 'Failed! with exit 0 fails the doc');
    // exec "succeeds" without producing output; the stale dir was cleared -> fails
    c = await mkCheckout(); const stale = await writeOut(c, 'click~old');
    err = undefined; try { await defaultRunScraper(rc, c, { exec: () => 'ok' }); } catch (e) { err = e; }
    ok(err && /no fresh/.test(err.message) && !existsSync(stale), 'stale-only output fails and is cleared');
    // stale dir kept (not cleared) is also rejected by the freshness check
    c = await mkCheckout(); const d = await writeOut(c, 'click');
    const old = new Date(Date.now() - 3600_000);
    for (const f of ['meta.json', 'index.json', 'db.json']) await utimes(join(d, f), old, old);
    err = undefined; try { await findOutputDir(c, 'click', Date.now()); } catch (e) { err = e; }
    ok(err && /no fresh/.test(err.message), 'findOutputDir rejects old files');
    // fresh output
    c = await mkCheckout(); await writeOut(c, 'click~old');
    const got = await defaultRunScraper(rc, c, { exec: async () => { await writeOut(c, 'click~new'); return 'done'; } });
    ok(basename(got) === 'click~new', 'fresh output accepted');
  } finally { if (prev !== undefined) process.env.ZEAL_FAKE_SCRAPER = prev; }
}

// 13. Sphinx inventory: fetched for the scraped release, merged into the docdb, version-checked
{
  const sqlite3 = await sqlite3InitModule();
  const invRecipe = recipe('click', { inventory: 'https://docs.example/en/{release}/objects.inv' });
  const invBytes = (version) => makeInventory(['click.Option py:class 1 guide/options.html#$ -'], { version });
  const urls = [];
  const fetchInventory = async (u) => { urls.push(u); return invBytes('8.1.7'); };
  const st = mem(); const ar = mem();
  r = await run({ ...base, archiveStore: ar, store: st, fetchInventory, recipes: [invRecipe], runScraper: scraperFor() });
  ok(r.results[0].action === 'new' && urls.join() === 'https://docs.example/en/8.1.7/objects.inv', `inventory URL uses the release (${urls})`);
  const ent = (await st.getJson('catalog.json')).docs[0].versions[0];
  const d = openDocDb(sqlite3, new Uint8Array(st.m.get(ent.url).bytes));
  const names = []; d.db.exec({ sql: 'SELECT name FROM searchIndex', rowMode: 'array', callback: (row) => names.push(row[0]) });
  ok(names.includes('click.Option') && d.meta.inventory === 'objects.inv 8.1.7', 'inventory entries are in the published docdb');
  d.close();
  const tarList = execFileSync('tar', ['-tzf', '-'], { input: ar.m.get('archive/click/8/8.1.7.tar.gz').bytes, encoding: 'utf8' });
  ok(tarList.split('\n').includes('./objects.inv'), 'objects.inv is archived with the scraper output');

  urls.length = 0;
  r = await run({ ...base, archiveStore: ar, store: st, fetchInventory, recipes: [invRecipe], runScraper: scraperFor() });
  ok(r.results[0].action === 'skip' && urls.length === 0, 'unchanged release skips without fetching the inventory');

  r = await run({ ...base, store: mem(), fetchInventory: async () => invBytes('9.0'), recipes: [invRecipe], runScraper: scraperFor() });
  ok(r.results[0].error && /9\.0/.test(r.results[0].error) && /8\.1\.7/.test(r.results[0].error), `inventory for another version fails the doc (${r.results[0].error})`);
  r = await run({ ...base, store: mem(), fetchInventory: async () => { throw new Error('HTTP 404'); }, recipes: [invRecipe], runScraper: scraperFor() });
  ok(r.results[0].error && /404/.test(r.results[0].error), 'inventory fetch failure fails the doc');
  urls.length = 0;
  r = await run({ ...base, store: mem(), fetchInventory, recipes: [recipe('click')], runScraper: scraperFor() });
  ok(r.results[0].action === 'new' && urls.length === 0, 'recipes without an inventory never fetch one');

  ok(inventoryMatches('2.4', '2.4') && inventoryMatches('2.4', '2.4.1') && inventoryMatches('2.4.1', '2.4') && inventoryMatches('', '2.4'), 'inventoryMatches accepts equal, prefix and blank');
  ok(!inventoryMatches('2.5', '2.4') && !inventoryMatches('2.40', '2.4') && !inventoryMatches('latest', '2.4'), 'inventoryMatches rejects other versions');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
