// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// The app's Worker script. Static assets (the app) are served by Cloudflare without running
// this; wrangler.jsonc sends only /catalog.json and /docs/* here (`run_worker_first`). It
// serves those read-only from the private docs bucket (the DOCS binding), so the bucket needs
// no public URL and no CORS rule, and the app reaches the catalog on its own origin.
//
// Bots: on Workers Free these requests stop at the daily request limit (Cloudflare answers
// 429) instead of billing, and every R2 read passes through here, so R2 reads can't exceed
// that limit either.

// The bucket keys this route may serve: the catalog, and .docdb files under docs/ (the only
// things the pipeline puts in this bucket). Empty, `.` and `..` segments are refused, so a
// path can't name anything else; refused keys are a 404 without touching R2.
export function keyFor(pathname) {
    let key;
    try { key = decodeURIComponent(pathname).replace(/^\//, ''); } catch { return null; }
    if (key === 'catalog.json') return key;
    const parts = key.split('/');
    const ok = parts.length >= 3 && parts[0] === 'docs' && key.endsWith('.docdb') &&
        parts.every((part) => part !== '' && part !== '.' && part !== '..');
    return ok ? key : null;
}

function text(status, body, extra = {}) {
    return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...extra } });
}

// Headers for an R2 object: what the pipeline stored (Content-Type, Cache-Control), its ETag
// and length, and nosniff.
function objectHeaders(object) {
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('ETag', object.httpEtag);
    headers.set('X-Content-Type-Options', 'nosniff');
    return headers;
}

export default {
    async fetch(request, env) {
        const method = request.method;
        if (method !== 'GET' && method !== 'HEAD') return text(405, 'Method Not Allowed\n', { Allow: 'GET, HEAD' });
        const key = keyFor(new URL(request.url).pathname);
        if (!key) return text(404, 'Not Found\n');

        if (method === 'HEAD') {
            const object = await env.DOCS.head(key);
            if (!object) return text(404, 'Not Found\n');
            const headers = objectHeaders(object);
            headers.set('Content-Length', String(object.size));
            return new Response(null, { headers });
        }

        // onlyIf with the request's headers: R2 checks If-None-Match / If-Modified-Since and
        // returns the object without a body when the client's copy is current.
        const object = await env.DOCS.get(key, { onlyIf: request.headers });
        if (!object) return text(404, 'Not Found\n');
        const headers = objectHeaders(object);
        if (!('body' in object) || !object.body) {
            const conditionalGet = request.headers.has('If-None-Match') || request.headers.has('If-Modified-Since');
            return new Response(null, { status: conditionalGet ? 304 : 412, headers });
        }
        return new Response(object.body, { headers });
    },
};
