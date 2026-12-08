// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Tests for the Worker's read-only docs route (worker/index.mjs), against an in-memory
// stand-in for the R2 binding.

import assert from 'node:assert/strict';
import worker, { keyFor } from './index.mjs';

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
}

// A minimal R2Bucket: get/head, onlyIf with If-None-Match, and the R2Object surface the
// route uses (writeHttpMetadata, httpEtag, size, body).
function fakeBucket(objects) {
    const reads = [];
    const meta = (key) => {
        const o = objects[key];
        return {
            key, size: o.body.length, httpEtag: `"${o.etag}"`,
            writeHttpMetadata(h) {
                if (o.contentType) h.set('Content-Type', o.contentType);
                if (o.cacheControl) h.set('Cache-Control', o.cacheControl);
            },
        };
    };
    return {
        reads,
        async head(key) { reads.push(['head', key]); return objects[key] ? meta(key) : null; },
        async get(key, opts = {}) {
            reads.push(['get', key]);
            if (!objects[key]) return null;
            const inm = opts.onlyIf?.get?.('If-None-Match');
            if (inm && inm === `"${objects[key].etag}"`) return meta(key);
            return { ...meta(key), body: new Blob([objects[key].body]).stream() };
        },
    };
}

const DOC = 'docs/click/8/click@8-8.1.8-f1-0123456789ab.docdb';
const objects = {
    'catalog.json': { body: '{"docs":[]}', etag: 'c1', contentType: 'application/json', cacheControl: 'no-cache' },
    [DOC]: { body: 'docdb-bytes', etag: 'd1', contentType: 'application/octet-stream', cacheControl: 'public, max-age=31536000, immutable' },
    'secret.txt': { body: 'nope', etag: 's1' },
};
const call = (path, init) => {
    const env = { DOCS: fakeBucket(objects) };
    return worker.fetch(new Request(`https://zeal-web.example.workers.dev${path}`, init), env).then((res) => ({ res, env }));
};

await test('keyFor allows the catalog and docdb files only', () => {
    assert.equal(keyFor('/catalog.json'), 'catalog.json');
    assert.equal(keyFor(`/${DOC}`), DOC);
    assert.equal(keyFor('/docs/a%2Fb/1/x.docdb'), 'docs/a/b/1/x.docdb');
    assert.equal(keyFor('/docs/pg/16/pg@16-16.4%2Bdeb-f1-ab.docdb'), 'docs/pg/16/pg@16-16.4+deb-f1-ab.docdb');
    for (const bad of ['/', '/secret.txt', '/docs/', '/docs/x.json', '/docs/../secret.txt', '/docs/a/../b.docdb',
        '/docs//a.docdb', '/docs/a/./b.docdb', '/catalog.json/', '/%E0%A4%A', '/docs/x.docdb', '/docs/a/.docdb/', '/catalog.json.docdb']) {
        assert.equal(keyFor(bad), null, bad);
    }
});

await test('GET catalog.json returns the stored body and headers', async () => {
    const { res } = await call('/catalog.json');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '{"docs":[]}');
    assert.equal(res.headers.get('Content-Type'), 'application/json');
    assert.equal(res.headers.get('Cache-Control'), 'no-cache');
    assert.equal(res.headers.get('ETag'), '"c1"');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});

await test('GET a docdb file streams it with its immutable cache policy', async () => {
    const { res } = await call(`/${DOC}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'docdb-bytes');
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
});

await test('If-None-Match with the current ETag gets 304 and no body', async () => {
    const { res } = await call('/catalog.json', { headers: { 'If-None-Match': '"c1"' } });
    assert.equal(res.status, 304);
    assert.equal(await res.text(), '');
    assert.equal(res.headers.get('ETag'), '"c1"');
});

await test('HEAD returns headers and length without reading the body', async () => {
    const { res, env } = await call(`/${DOC}`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Length'), String('docdb-bytes'.length));
    assert.deepEqual(env.DOCS.reads, [['head', DOC]]);
});

await test('a missing doc is a 404', async () => {
    const { res } = await call('/docs/click/8/missing.docdb');
    assert.equal(res.status, 404);
});

await test('keys outside the route are 404 without reading R2', async () => {
    for (const path of ['/secret.txt', '/docs/../secret.txt']) {
        const { res, env } = await call(path);
        assert.equal(res.status, 404, path);
        assert.deepEqual(env.DOCS.reads, [], path);
    }
});

await test('writes and other methods are refused', async () => {
    for (const method of ['PUT', 'POST', 'DELETE', 'OPTIONS']) {
        const { res, env } = await call('/catalog.json', { method, body: method === 'PUT' || method === 'POST' ? 'x' : undefined });
        assert.equal(res.status, 405, method);
        assert.equal(res.headers.get('Allow'), 'GET, HEAD');
        assert.deepEqual(env.DOCS.reads, [], method);
    }
});

console.log(`\n${passed} passed`);
