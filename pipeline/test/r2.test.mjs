// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Tests for pipeline/r2.mjs with a fake S3 SDK: the startup bucket check, which errors
// count as "no object yet", and that every error names the bucket.
//   node pipeline/test/r2.test.mjs

import assert from 'node:assert/strict';
import { createR2Store } from '../r2.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const awsError = (name, status, message = name) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

// A fake SDK whose client answers each command through `handler(commandName, input)`.
function fakeSdk(handler) {
  const sent = [];
  const cmd = (type) => class { constructor(input) { this.type = type; this.input = input; } };
  class S3Client {
    constructor(config) { this.config = config; }
    async send(c) { sent.push([c.type, c.input]); return handler(c.type, c.input); }
  }
  return { sent, sdk: { S3Client, GetObjectCommand: cmd('Get'), PutObjectCommand: cmd('Put'), HeadBucketCommand: cmd('Head') } };
}

const env = { R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'zeal-docs', R2_ARCHIVE_BUCKET: 'zeal-docs-archive' };

await test('missing env is reported before any request', async () => {
  const { sdk, sent } = fakeSdk(() => ({}));
  await assert.rejects(createR2Store({ ...env, R2_BUCKET: '' }, 'R2_BUCKET', { sdk }), /missing env R2_BUCKET/);
  assert.equal(sent.length, 0);
});

await test('the bucket is checked at startup', async () => {
  const { sdk, sent } = fakeSdk(() => ({}));
  await createR2Store(env, 'R2_ARCHIVE_BUCKET', { sdk });
  assert.deepEqual(sent, [['Head', { Bucket: 'zeal-docs-archive' }]]);
});

await test('a missing bucket fails at startup, naming it and the variable', async () => {
  const { sdk } = fakeSdk((type) => { if (type === 'Head') throw awsError('NotFound', 404); });
  await assert.rejects(createR2Store(env, 'R2_ARCHIVE_BUCKET', { sdk }),
    /R2 bucket "zeal-docs-archive" \(R2_ARCHIVE_BUCKET\): not found\. Check the name/);
});

await test('access denied and bad credentials get their own messages', async () => {
  for (const [err, re] of [[awsError('Forbidden', 403), /access denied/], [awsError('Unauthorized', 401), /credentials rejected/]]) {
    const { sdk } = fakeSdk(() => { throw err; });
    await assert.rejects(createR2Store(env, 'R2_BUCKET', { sdk }), re);
  }
});

await test('getJson: a missing key is null, a missing bucket is an error', async () => {
  let getErr = awsError('NoSuchKey', 404);
  const { sdk } = fakeSdk((type) => { if (type === 'Get') throw getErr; return {}; });
  const store = await createR2Store(env, 'R2_BUCKET', { sdk });
  assert.equal(await store.getJson('catalog.json'), null);
  getErr = awsError('NoSuchBucket', 404, 'The specified bucket does not exist.');
  await assert.rejects(store.getJson('catalog.json'),
    /R2 bucket "zeal-docs" \(R2_BUCKET\): get catalog\.json: NoSuchBucket: The specified bucket does not exist\./);
});

await test('getJson parses the object body', async () => {
  const { sdk } = fakeSdk((type) => (type === 'Get' ? { Body: { transformToString: async () => '{"docs":[]}' } } : {}));
  const store = await createR2Store(env, 'R2_BUCKET', { sdk });
  assert.deepEqual(await store.getJson('catalog.json'), { docs: [] });
});

await test('put errors name the bucket and key', async () => {
  const { sdk, sent } = fakeSdk((type) => { if (type === 'Put') throw awsError('NoSuchBucket', 404, 'The specified bucket does not exist.'); return {}; });
  const store = await createR2Store(env, 'R2_ARCHIVE_BUCKET', { sdk });
  await assert.rejects(store.put('archive/click/8/8.1.8.tar.gz', new Uint8Array(1), 'application/gzip', 'private, no-store'),
    /R2 bucket "zeal-docs-archive" \(R2_ARCHIVE_BUCKET\): put archive\/click\/8\/8\.1\.8\.tar\.gz: NoSuchBucket/);
  assert.deepEqual(sent.at(-1)[1], { Bucket: 'zeal-docs-archive', Key: 'archive/click/8/8.1.8.tar.gz', Body: new Uint8Array(1), ContentType: 'application/gzip', CacheControl: 'private, no-store' });
});

console.log(`\n${passed} passed`);
