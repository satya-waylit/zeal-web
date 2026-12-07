// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Builds the deployable site: the git-tracked files under web/, minus tests and notes,
// copied into an output folder that wrangler.jsonc serves as Workers static assets.
// With a catalog URL, it is written into the copy's config.mjs as DEFAULT_CATALOG_URL;
// the source file keeps its empty default.
//
//   node deploy/build-site.mjs [--out dist/site] [--catalog-url https://.../catalog.json]
//   (CATALOG_URL in the environment works too; the flag wins.)

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Tracked files under web/ that are not part of the app.
export function isShipped(path) {
    return !(
        path.startsWith('tests/') ||
        path.endsWith('.test.mjs') ||
        path.endsWith('.md')
    );
}

// The value for DEFAULT_CATALOG_URL. Blank stays blank (the app then offers local import
// only); anything else must be an absolute https URL.
export function checkCatalogUrl(value) {
    const url = (value || '').trim();
    if (!url) return '';
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error(`catalog URL is not a URL: ${url}`); }
    if (parsed.protocol !== 'https:') throw new Error(`catalog URL must be https: ${url}`);
    return url;
}

// Cloudflare's default HTML handling redirects /index.html to /. The installed PWA starts at
// ./index.html (manifest start_url) and the service worker precaches it; a cached redirect
// can't answer a navigation, so offline launch fails. wrangler.jsonc turns that handling off
// ("html_handling": "none"), and this rule serves index.html at / instead (a rewrite, not a
// redirect). Wrangler reads _redirects at deploy and doesn't serve it.
export const REDIRECTS = '/ /index.html 200\n';

const CATALOG_LINE = /^export const DEFAULT_CATALOG_URL = '';$/m;

// config.mjs source with the catalog URL filled in.
export function withCatalogUrl(source, url) {
    if (!CATALOG_LINE.test(source)) throw new Error("config.mjs has no `export const DEFAULT_CATALOG_URL = '';` line");
    // A function replacement, so `$&` and friends in the URL stay literal.
    return source.replace(CATALOG_LINE, () => `export const DEFAULT_CATALOG_URL = ${JSON.stringify(url)};`);
}

export function buildSite({ out, catalogUrl = '', root = ROOT } = {}) {
    const url = checkCatalogUrl(catalogUrl);
    const web = join(root, 'web');
    const files = execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: web, encoding: 'utf8' })
        .split('\0').filter(Boolean).filter(isShipped);
    rmSync(out, { recursive: true, force: true });
    for (const file of files) {
        const to = join(out, file);
        mkdirSync(dirname(to), { recursive: true });
        cpSync(join(web, file), to);
    }
    writeFileSync(join(out, '_redirects'), REDIRECTS);
    if (url) {
        const config = join(out, 'config.mjs');
        writeFileSync(config, withCatalogUrl(readFileSync(config, 'utf8'), url));
    }
    return { files, catalogUrl: url };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { values } = parseArgs({
        options: { out: { type: 'string', default: 'dist/site' }, 'catalog-url': { type: 'string' } },
    });
    const out = resolve(values.out);
    const { files, catalogUrl } = buildSite({ out, catalogUrl: values['catalog-url'] ?? process.env.CATALOG_URL });
    console.log(`built ${files.length} files into ${relative(process.cwd(), out) || '.'}`);
    console.log(catalogUrl ? `catalog: ${catalogUrl}` : 'catalog: none (DEFAULT_CATALOG_URL left empty)');
}
