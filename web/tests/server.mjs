// Copyright (C) Oleg Shparber, et al. <https://zealdocs.org>
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Zero-dependency static file server for the Playwright integration suite — the
// test-time stand-in for the Caddyfile. It serves web/ with the two headers the
// app actually depends on:
//   - Content-Type: application/wasm for .wasm, so sqlite3.wasm streaming-compiles
//     (the same reason the Caddyfile sets the wasm mime);
//   - Cache-Control: no-cache, so each test run sees the current source.
// localhost is a secure context, so the Service Worker + OPFS backend the suite
// exercises are available without TLS. Caddy isn't required to run the tests.
//
//   node web/tests/server.mjs [port]      # default 8084 (or $PORT)

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = normalize(join(here, '..'));        // the web/ directory
const PORT = Number(process.argv[2] || process.env.PORT || 8084);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        let pathname = decodeURIComponent(url.pathname);
        if (pathname.endsWith('/')) pathname += 'index.html';

        // Resolve under ROOT and refuse anything that escapes it (path traversal).
        const filePath = normalize(join(ROOT, pathname));
        if (filePath !== ROOT && !filePath.startsWith(ROOT + '/')) {
            res.writeHead(403).end('Forbidden');
            return;
        }

        const info = await stat(filePath).catch(() => null);
        if (!info || !info.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
            return;
        }

        const body = await readFile(filePath);
        res.writeHead(200, {
            'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            'Content-Length': body.length,
            // The app needs no COOP/COEP (see Caddyfile); OPFS + SW work without it.
        });
        res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`Server error: ${e.message}`);
    }
});

server.listen(PORT, () => {
    console.log(`zeal test server: http://localhost:${PORT}  (root: ${ROOT})`);
});
