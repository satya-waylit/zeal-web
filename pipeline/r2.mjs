// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Cloudflare R2 object store (S3-compatible) for the docset pipeline.
// Credentials come from env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and the
// bucket named by `bucketVar` (R2_BUCKET for the docs, R2_ARCHIVE_BUCKET for private archives).
//
// The store checks its bucket when it is created (HeadBucket), so a wrong name, account or
// token fails the run up front, naming the bucket, instead of partway through a doc.

// Why HeadBucket failed, in words an operator can act on.
function bucketProblem(e) {
  const status = e?.$metadata?.httpStatusCode;
  if (e?.name === 'NoSuchBucket' || e?.name === 'NotFound' || status === 404) {
    return 'not found. Check the name, that R2_ACCOUNT_ID is the account the bucket is in, and that the bucket has no jurisdiction (EU/FedRAMP buckets use another endpoint)';
  }
  if (e?.name === 'AccessDenied' || e?.name === 'Forbidden' || status === 403) {
    return 'access denied. Check that the R2 API token has Object Read & Write and includes this bucket';
  }
  if (status === 401) return 'credentials rejected. Check R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY';
  return `${e?.name || 'error'}${status ? ` (HTTP ${status})` : ''}: ${e?.message || e}`;
}

// `sdk` is injectable for tests; by default the AWS SDK is imported lazily, so unit tests
// and --dry-run don't need it.
export async function createR2Store(env = process.env, bucketVar = 'R2_BUCKET', { sdk } = {}) {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', bucketVar]) {
    if (!env[k]) throw new Error(`missing env ${k}`);
  }
  const { S3Client, GetObjectCommand, PutObjectCommand, HeadBucketCommand } = sdk ?? await import('@aws-sdk/client-s3');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  const Bucket = env[bucketVar];
  const where = `R2 bucket "${Bucket}" (${bucketVar})`;

  try {
    await client.send(new HeadBucketCommand({ Bucket }));
  } catch (e) {
    throw new Error(`${where}: ${bucketProblem(e)}`, { cause: e });
  }

  return {
    async getJson(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return JSON.parse(await res.Body.transformToString());
      } catch (e) {
        // Only a missing key means "not there yet"; a missing bucket must not read as an
        // empty catalog.
        if (e?.name === 'NoSuchKey') return null;
        throw new Error(`${where}: get ${key}: ${e?.name || 'error'}: ${e?.message || e}`, { cause: e });
      }
    },
    async put(key, bytes, contentType, cacheControl) {
      try {
        await client.send(new PutObjectCommand({
          Bucket, Key: key, Body: bytes, ContentType: contentType, CacheControl: cacheControl,
        }));
      } catch (e) {
        throw new Error(`${where}: put ${key}: ${e?.name || 'error'}: ${e?.message || e}`, { cause: e });
      }
    },
  };
}
