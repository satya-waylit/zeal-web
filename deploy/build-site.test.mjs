// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Tests for deploy/build-site.mjs: what ships, the catalog URL, and that every file the
// service worker precaches is in the built site (a missing one breaks offline boot).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSite, checkCatalogUrl, isShipped, withCacheVersion, withCatalogUrl } from './build-site.mjs';

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`ok - ${name}`);
}

test('tests, unit tests and notes do not ship', () => {
    assert.equal(isShipped('tests/catalog.spec.mjs'), false);
    assert.equal(isShipped('docdb.test.mjs'), false);
    assert.equal(isShipped('PERF.md'), false);
    assert.equal(isShipped('docdb.mjs'), true);
    assert.equal(isShipped('vendor/sqlite3.wasm'), true);
});

test('catalog URL: blank stays blank, https only', () => {
    assert.equal(checkCatalogUrl(undefined), '');
    assert.equal(checkCatalogUrl('  '), '');
    assert.equal(checkCatalogUrl(' https://pub-1.r2.dev/catalog.json '), 'https://pub-1.r2.dev/catalog.json');
    assert.throws(() => checkCatalogUrl('http://pub-1.r2.dev/catalog.json'), /must be https/);
    assert.throws(() => checkCatalogUrl('pub-1.r2.dev/catalog.json'), /not a URL/);
});

test('withCatalogUrl fills the default and refuses an unexpected config', () => {
    const src = "// x\nexport const DEFAULT_CATALOG_URL = '';\nexport function f() {}\n";
    assert.equal(
        withCatalogUrl(src, 'https://a.example/catalog.json'),
        '// x\nexport const DEFAULT_CATALOG_URL = "https://a.example/catalog.json";\nexport function f() {}\n',
    );
    assert.match(
        withCatalogUrl(src, 'https://a.example/catalog.json?k=$&$1'),
        /DEFAULT_CATALOG_URL = "https:\/\/a\.example\/catalog\.json\?k=\$&\$1";/,
    );
    assert.throws(() => withCatalogUrl("export const DEFAULT_CATALOG_URL = 'x';", 'https://a.example/'), /no `export const/);
});

test('withCacheVersion appends the build and refuses an unexpected sw.js', () => {
    assert.equal(withCacheVersion("// x\nconst CACHE_VERSION = 'zeal-shell-v14';   // note\n", 'abc123'),
        "// x\nconst CACHE_VERSION = 'zeal-shell-v14+abc123';   // note\n");
    assert.throws(() => withCacheVersion("const CACHE = 'x';", 'abc'), /no `const CACHE_VERSION/);
    // Already stamped: refused rather than stamped twice.
    assert.throws(() => withCacheVersion("const CACHE_VERSION = 'v14+abc';", 'def'), /no `const CACHE_VERSION/);
});

const out = mkdtempSync(join(tmpdir(), 'zeal-site-'));
try {
    test('the built site holds every precached shell file and no tests', () => {
        buildSite({ out, catalogUrl: 'https://cat.example/catalog.json' });
        const sw = readFileSync(join(out, 'sw.js'), 'utf8');
        const shell = sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
        assert.ok(shell.length > 10, 'parsed the SHELL list');
        for (const entry of shell) {
            const file = entry === './' ? 'index.html' : entry.replace(/^\.\//, '');
            assert.ok(existsSync(join(out, file)), `precached ${entry} is in the site`);
        }
        assert.equal(readFileSync(join(out, '_redirects'), 'utf8'), '/ /index.html 200\n');
        assert.equal(existsSync(join(out, 'tests')), false);
        assert.equal(existsSync(join(out, 'docdb.test.mjs')), false);
        assert.match(readFileSync(join(out, 'config.mjs'), 'utf8'), /DEFAULT_CATALOG_URL = "https:\/\/cat\.example\/catalog\.json";/);
    });

    test('without a catalog URL the copy keeps the empty default', () => {
        buildSite({ out });
        assert.match(readFileSync(join(out, 'config.mjs'), 'utf8'), /DEFAULT_CATALOG_URL = '';/);
    });

    test('sw.js gets a content hash: same input, same hash; any change, a new one', () => {
        const cacheVersion = () => readFileSync(join(out, 'sw.js'), 'utf8').match(/const CACHE_VERSION = '([^']+)';/)[1];
        const a = buildSite({ out, catalogUrl: 'https://a.example/catalog.json' });
        const first = cacheVersion();
        assert.match(first, /^zeal-shell-v\d+\+[0-9a-f]{12}$/);
        assert.equal(first.split('+')[1], a.build);
        buildSite({ out, catalogUrl: 'https://a.example/catalog.json' });
        assert.equal(cacheVersion(), first, 'rebuilding the same tree keeps the version');
        buildSite({ out, catalogUrl: 'https://b.example/catalog.json' });
        assert.notEqual(cacheVersion(), first, 'a new catalog URL is a new version');
    });
} finally {
    rmSync(out, { recursive: true, force: true });
}

console.log(`\n${passed} passed`);
