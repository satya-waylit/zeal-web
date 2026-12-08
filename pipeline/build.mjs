// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Docset build CLI: DevDocs scraper output -> docdb files + catalog.json on R2.
//   node pipeline/build.mjs --devdocs <checkout> [--only <doc>] [--dry-run]

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { devdocsToDocDb } from './devdocs-to-docdb.mjs';
import { seriesOf, planAction, prune, supportedSeries } from './versions.mjs';
import { emptyCatalog, upsertVersion, removeVersion } from './catalog.mjs';
import { DOCDB_FORMAT } from '../web/docdb.mjs';
import { parseInventory } from './sphinx-inventory.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const IMMUTABLE = 'public, max-age=31536000, immutable';

const isOutputName = (name, slug) => name === slug || name.startsWith(`${slug}~`);
const CLOCK_TOLERANCE_MS = 2000;

/** Delete previous `slug` / `slug~*` output dirs so only a fresh scrape can satisfy findOutputDir. */
export async function clearOutputDirs(checkout, slug) {
  const base = join(checkout, 'public', 'docs');
  let names = [];
  try { names = await readdir(base); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names) if (isOutputName(name, slug)) await rm(join(base, name), { recursive: true, force: true });
}

/**
 * Newest (by mtime) dir in <checkout>/public/docs named `slug` or starting with `slug~`, accepted
 * only if meta.json, index.json and db.json all exist and were written at/after `since` (ms epoch).
 */
export async function findOutputDir(checkout, slug, since = 0) {
  const base = join(checkout, 'public', 'docs');
  let best = null;
  for (const name of await readdir(base)) {
    if (!isOutputName(name, slug)) continue;
    const dir = join(base, name);
    const s = await stat(dir);
    if (!s.isDirectory()) continue;
    let fresh = true;
    for (const f of ['meta.json', 'index.json', 'db.json']) {
      try { if ((await stat(join(dir, f))).mtimeMs < since - CLOCK_TOLERANCE_MS) fresh = false; } catch { fresh = false; }
    }
    if (fresh && (!best || s.mtimeMs > best.mtimeMs)) best = { path: dir, mtimeMs: s.mtimeMs };
  }
  if (!best) throw new Error(`no fresh DevDocs output for "${slug}" in ${base}`);
  return best.path;
}

/** Run a command, tee its output to our stdout/stderr, and return it. Throws on non-zero exit. */
export function execCapture(cmd, args, opts) {
  const r = spawnSync(cmd, args, { ...opts, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} exited ${r.status}`);
  return `${r.stdout ?? ''}${r.stderr ?? ''}`;
}

/**
 * Run a recipe's optional `prepare` shell command in the DevDocs checkout (e.g. to fetch the local
 * sources a FileScraper reads). A non-zero exit throws, which fails just that doc.
 */
export function runPrepare(recipe, checkout) {
  if (!recipe.prepare) return;
  try {
    // ZEAL_PIPELINE_DIR lets a prepare run scripts shipped in pipeline/ (e.g.
    // prepare/go.sh) while its cwd is the DevDocs checkout.
    execFileSync('bash', ['-eo', 'pipefail', '-c', recipe.prepare],
      { cwd: checkout, stdio: 'inherit', env: { ...process.env, ZEAL_PIPELINE_DIR: HERE } });
  } catch (e) {
    throw new Error(`prepare for "${recipe.doc}" failed (${e.status != null ? `exit ${e.status}` : e.message})`);
  }
}

/**
 * Default scraper: overlay + prepare + thor in a DevDocs checkout (or a fixture copy under
 * ZEAL_FAKE_SCRAPER, which ignores `prepare`).
 */
export async function defaultRunScraper(recipe, checkout, { exec = execCapture } = {}) {
  if (process.env.ZEAL_FAKE_SCRAPER) {
    const tmp = await mkdtemp(join(tmpdir(), 'zeal-fake-'));
    await cp(process.env.ZEAL_FAKE_SCRAPER, tmp, { recursive: true });
    return tmp;
  }
  const overlay = join(HERE, 'overlay');
  if (recipe.overlay && existsSync(overlay)) await cp(overlay, checkout, { recursive: true });
  runPrepare(recipe, checkout);
  // DevDocs can print "Failed!" and still exit 0; never fall back to an earlier build's output.
  await clearOutputDirs(checkout, recipe.devdocs);
  const started = Date.now();
  const out = await exec('bundle', ['exec', 'thor', 'docs:generate', recipe.devdocs, '--force'], { cwd: checkout });
  if (/Failed!/.test(String(out ?? ''))) throw new Error(`DevDocs scrape of "${recipe.devdocs}" reported Failed!`);
  return findOutputDir(checkout, recipe.devdocs, started);
}

/** Remove scraper temp copies we created (zeal-fake-*) once converted. */
async function cleanupTemp(dir) {
  if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith('zeal-fake-')) await rm(dir, { recursive: true, force: true });
}

async function fsStore(outDir) {
  return {
    async getJson(key) {
      try { return JSON.parse(await readFile(join(outDir, key), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async put(key, bytes) {
      const p = join(outDir, key);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes);
    },
  };
}

async function fetchInventoryDefault(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`objects.inv ${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** True when an inventory's `# Version:` fits the scraped release: equal, one a dotted prefix of the other, or blank. */
export function inventoryMatches(invVersion, release) {
  if (!invVersion) return true;
  const a = String(invVersion), b = String(release);
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

/**
 * Fetch the recipe's Sphinx inventory (`{release}` in its URL is the scraped release) into the
 * scraper output dir, where the converter picks it up and the archive keeps it. A fetch failure or
 * an inventory for another version fails the doc rather than publishing a page-only index.
 */
async function addInventory(dir, recipe, release, o) {
  const url = recipe.inventory.replaceAll('{release}', release);
  const bytes = await o.fetchInventory(url);
  const { version, items } = parseInventory(bytes);
  if (!inventoryMatches(version, release)) throw new Error(`objects.inv at ${url} is for version ${version}, not ${release}`);
  await writeFile(join(dir, 'objects.inv'), bytes);
  o.log(`  ${recipe.doc}: objects.inv ${version || '(no version)'}, ${items.length} objects`);
}

async function fetchEolDefault(slug) {
  const res = await fetch(`https://endoflife.date/api/${slug}.json`);
  if (!res.ok) throw new Error(`endoflife.date ${slug}: HTTP ${res.status}`);
  return res.json();
}

function gitCommit(checkout) {
  try { return execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

async function archiveDir(dir) {
  const tmp = await mkdtemp(join(tmpdir(), 'zeal-archive-'));
  try {
    const file = join(tmp, 'a.tar.gz');
    execFileSync('tar', ['-czf', file, '-C', dir, '.']);
    return await readFile(file);
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

async function buildOne(recipe, o, state) {
  const dir = await o.runScraper(recipe, o.devdocs);
  try { return await buildFrom(dir, recipe, o, state); } finally { await o.cleanup(dir); }
}

async function buildFrom(dir, recipe, o, state) {
  const metaPath = join(dir, 'meta.json');
  const dm = JSON.parse(await readFile(metaPath, 'utf8'));
  const commit = gitCommit(o.devdocs);
  let release = dm.release;
  if (!release) {
    if (recipe.series !== 'none') throw new Error(`DevDocs meta for "${recipe.devdocs}" has no release; cannot derive a ${recipe.series} version`);
    // Unversioned doc: a short content hash, so unchanged content is skipped.
    const h = createHash('sha256');
    for (const f of ['db.json', 'index.json']) h.update(await readFile(join(dir, f)));
    release = h.digest('hex').slice(0, 12);
    await writeFile(metaPath, JSON.stringify({ ...dm, release }));
  }
  const version = seriesOf(release, recipe.series);
  const id = `${recipe.doc}@${version}`;

  const row = state.catalog.docs.find((d) => d.doc === recipe.doc);
  const published = row?.versions.find((v) => v.version === version);
  const action = planAction(published, { version, release, docdbFormat: o.docdbFormat });

  if (action !== 'skip') {
    if (recipe.inventory) await addInventory(dir, recipe, release, o);
    const { bytes } = await devdocsToDocDb(state.sqlite3, dir, {
      doc: recipe.doc, version, color: recipe.color, icon: recipe.icon, devdocsCommit: commit,
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // Content-addressed: built_at differs per build, so a key must never map to two byte strings.
    const url = `docs/${recipe.doc}/${version}/${id}-${release}-f${o.docdbFormat}-${sha256.slice(0, 12)}.docdb`;
    await o.store.put(url, bytes, 'application/octet-stream', IMMUTABLE);
    if (o.archiveStore) {
      await o.archiveStore.put(`archive/${recipe.doc}/${version}/${release}.tar.gz`, await archiveDir(dir), 'application/gzip', 'private, no-store');
    } else o.log(`  ${recipe.doc}: R2_ARCHIVE_BUCKET not set; skipping archive`);
    // Only after the file is uploaded: the catalog must never point at a missing file.
    upsertVersion(state.catalog, recipe, {
      id, version, release, url, size: bytes.byteLength,
      sha256,
      published: o.now.toISOString(), docdbFormat: o.docdbFormat,
    }, o.now);
    state.changed = true;
  }

  // Prune this doc's versions only; dropped versions leave the catalog, files stay in the bucket.
  const cur = state.catalog.docs.find((d) => d.doc === recipe.doc);
  if (cur) {
    let supported = new Set();
    if (recipe.eol) {
      try { supported = supportedSeries(await o.fetchEol(recipe.eol), o.now); } catch (e) { o.log(`  ${recipe.doc}: endoflife.date unavailable (${e.message}); no extra supported versions`); }
    }
    const { drop } = prune(cur.versions.map((v) => v.version), { keep: recipe.keep, supported });
    for (const v of drop) { removeVersion(state.catalog, recipe.doc, v, o.now); state.changed = true; }
  }
  return action;
}

export async function run(opts = {}) {
  const o = {
    devdocs: opts.devdocs, only: opts.only, now: opts.now ?? new Date(), log: opts.log ?? console.log,
    runScraper: opts.runScraper ?? defaultRunScraper, fetchEol: opts.fetchEol ?? fetchEolDefault,
    fetchInventory: opts.fetchInventory ?? fetchInventoryDefault,
    store: opts.store, archiveStore: opts.archiveStore ?? null, docdbFormat: opts.docdbFormat ?? DOCDB_FORMAT,
    cleanup: opts.cleanup ?? cleanupTemp,
  };
  let recipes = opts.recipes ?? JSON.parse(await readFile(join(HERE, 'docs.json'), 'utf8'));
  if (o.only) recipes = recipes.filter((r) => r.doc === o.only);
  if (!recipes.length) { o.log(`no recipes match${o.only ? ` --only ${o.only}` : ''}`); return { exitCode: 1, results: [] }; }
  if (!o.store) {
    if (opts.dryRun) {
      const out = resolve(opts.outDir ?? 'out');
      o.store = await fsStore(out);
      o.archiveStore = await fsStore(join(out, '_private'));
    } else {
      const r2 = await import('./r2.mjs');
      o.store = await r2.createR2Store();
      if (process.env.R2_ARCHIVE_BUCKET) o.archiveStore = await r2.createR2Store(process.env, 'R2_ARCHIVE_BUCKET');
    }
  }

  const sqlite3 = await (await import('@sqlite.org/sqlite-wasm')).default();
  const state = { sqlite3, catalog: (await o.store.getJson('catalog.json')) ?? emptyCatalog(), changed: false };
  const results = [];
  // Publish the catalog after every doc that changed it, right after that doc's own file, so a
  // job timeout or a later failure keeps every doc already built. A catalog entry is only added
  // once its file is uploaded, so each published catalog points at files that exist.
  const publishCatalog = async () => {
    if (!state.changed) return;
    state.catalog.generated = o.now.toISOString();
    await o.store.put('catalog.json', JSON.stringify(state.catalog, null, 2), 'application/json', 'no-cache');
    state.changed = false;
  };
  for (const recipe of recipes) {
    let result;
    try {
      const action = await buildOne(recipe, o, state);
      o.log(`${recipe.doc}: ${action}`);
      result = { doc: recipe.doc, action };
    } catch (e) {
      o.log(`${recipe.doc}: FAILED ${e.message}`);
      result = { doc: recipe.doc, error: e.message };
    }
    try {
      await publishCatalog();
    } catch (e) {
      // Stays changed: the next doc's publish retries with this doc's entry included.
      o.log(`${recipe.doc}: FAILED catalog upload ${e.message}`);
      if (!result.error) result = { doc: recipe.doc, error: `catalog upload: ${e.message}` };
    }
    results.push(result);
  }
  return { exitCode: results.every((r) => r.error) ? 1 : 0, results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'));
  const { values } = parseArgs({ args, options: { devdocs: { type: 'string' }, only: { type: 'string' }, 'dry-run': { type: 'boolean' }, out: { type: 'string' } } });
  try {
    const { exitCode } = await run({ devdocs: values.devdocs, only: values.only, dryRun: values['dry-run'], outDir: values.out });
    process.exit(exitCode);
  } catch (e) {
    // Setup failures (e.g. an R2 bucket that can't be reached): one readable line, not a stack.
    console.error(`FAILED ${e.message}`);
    process.exit(1);
  }
}
