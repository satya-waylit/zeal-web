// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Cloudflare R2 object store (S3-compatible) for the docset pipeline.
// Credentials come from env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET.

export async function createR2Store(env = process.env) {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
    if (!env[k]) throw new Error(`missing env ${k}`);
  }
  // Lazy import so unit tests and --dry-run don't need the SDK installed.
  const { S3Client, GetObjectCommand, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  const Bucket = env.R2_BUCKET;
  return {
    async getJson(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return JSON.parse(await res.Body.transformToString());
      } catch (e) {
        if (e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return null;
        throw e;
      }
    },
    async put(key, bytes, contentType, cacheControl) {
      await client.send(new PutObjectCommand({
        Bucket, Key: key, Body: bytes, ContentType: contentType, CacheControl: cacheControl,
      }));
    },
  };
}
