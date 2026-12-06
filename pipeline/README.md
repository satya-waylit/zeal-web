# Docset pipeline

Turns DevDocs scraper output into per-version SQLite docdb files plus a `catalog.json`,
published to Cloudflare R2. Recipes live in `docs.json`.

## Run locally

Dry run with a fixture instead of DevDocs (writes to `./out/`, gitignored):

    ZEAL_FAKE_SCRAPER=pipeline/test/fixtures/devdocs/click \
      node pipeline/build.mjs --dry-run --only click --devdocs /tmp/x
    cat out/catalog.json

Against a real DevDocs checkout (needs Ruby and its bundle installed there):

    git clone https://github.com/freeCodeCamp/devdocs devdocs
    (cd devdocs && bundle install)
    pnpm run pipeline:build -- --devdocs devdocs --dry-run --only celery

Drop `--dry-run` to upload to R2.

## R2 environment

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (public bucket),
and optionally `R2_ARCHIVE_BUCKET` (a separate private bucket). In CI these are repository
secrets used by `.github/workflows/docsets.yml`; until the first four are all set, its build
job is skipped (a `check` job reports the missing secrets as a notice). The build job's
timeout is 240 minutes. When `R2_ARCHIVE_BUCKET` is unset, archiving is skipped with a log
line.

### CORS on the public bucket

The PWA fetches `catalog.json` and the `.docdb` files straight from the public bucket, from
the app's own origin, so the bucket needs a CORS policy that allows `GET` and `HEAD` from
every origin the app is served from (production, plus `http://localhost:8080` if you test
against the real bucket locally). Without it the browser blocks the responses and the app
says it can't reach the catalog. Set it in the Cloudflare dashboard (R2 > bucket > Settings >
CORS policy) or with `wrangler r2 bucket cors set <bucket> --file cors.json`. The R2 policy
applies to the whole bucket, which only holds `catalog.json` and `docs/`:

```json
[
  {
    "AllowedOrigins": ["https://docs.example.com", "http://localhost:8080"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 86400
  }
]
```

Replace the origins with yours (scheme + host + port, no trailing slash). The private
archive bucket needs no CORS policy.

## Bucket layout

Public bucket (`R2_BUCKET`), fronted by the r2.dev URL or a custom domain:

- `catalog.json` - `Cache-Control: no-cache`. Re-uploaded after each doc that changes it,
  right after that doc's own file, so a job that times out keeps every doc already built.
  An entry is only added once its file is uploaded, so the catalog never points at a
  missing file.
- `docs/<doc>/<version>/<doc>@<version>-<release>-f<docdbFormat>.docdb` - immutable; a new
  release or docdb format gets a new file name.

Private bucket (`R2_ARCHIVE_BUCKET`), never exposed publicly:

- `archive/<doc>/<version>/<release>.tar.gz` - raw DevDocs output.

Pruned versions are removed from the catalog only; their files stay in the bucket.
In `--dry-run`, archives are written under `out/_private/`.

## Versions and releases

Each recipe's `series` (`major`, `minor` or `none`) maps a DevDocs release to the version
users pick. A `"none"` doc (e.g. `javascript`, from MDN) has no release in DevDocs, so its
release is a 12-hex content hash of the scraped output. Unchanged content keeps the same
hash and is skipped, but MDN changes almost every week, so a `"none"` doc is republished
often and users may see "update available" for it most weeks.

## Recipes that need local sources (`prepare`)

A recipe may set `"prepare"`: a shell command run with `bash -eo pipefail -c`, with the
DevDocs checkout as its working directory, after the overlay is copied in and before
`thor docs:generate`. Use it to fetch or build the sources a scraper reads from disk. A
failing `prepare` (non-zero exit) fails just that doc; the rest of the run carries on. The
fake scraper (`ZEAL_FAKE_SCRAPER`) ignores it.

Some DevDocs scrapers don't crawl a website. DevDocs' `FileScraper` reads files under the
checkout (by default `docs/<scraper name>...`), and some scrapers read a local server
instead.

- `go` has a `prepare`. DevDocs' Go scraper reads a local `godoc` at
  `http://localhost:6060/pkg/`. The step skips everything if that URL already answers.
  Otherwise it does three things:
  - installs godoc with the runner's Go (`go install golang.org/x/tools/cmd/godoc@latest`,
    giving `$(go env GOPATH)/bin/godoc`);
  - starts godoc detached on :6060 (`nohup setsid ... </dev/null >/tmp/godoc.log 2>&1 &`).
    The redirects matter: they let the prepare shell exit while the server keeps running
    for `thor docs:generate`, without the server holding the parent's pipes open;
  - polls `/pkg/` for up to 120 s, and fails, printing the tail of `/tmp/godoc.log`, if it
    never answers.

  This was checked locally (Go 1.27): godoc installs and serves `/pkg/`, and `runPrepare`
  returns with the server still running. It has not been run in CI yet, and the full Go
  scrape has not been run.
- `python`, `bash`, `redis` still have no `prepare`. They are probably `FileScraper`s that
  read downloaded docs from the checkout's `docs/` directory (from memory, not verified,
  since DevDocs can't be checked offline). Until each has one, those docs fail and are
  skipped in each run. Before setting one, check the recipe's scraper class in DevDocs'
  `lib/docs/scrapers/` (`FileScraper` vs `UrlScraper`, and its `options[:...]` or source
  path comments) for exactly what it expects and where; don't guess download URLs.

## Overlay scrapers

`overlay/` holds our own DevDocs scrapers (e.g. `crispy_forms`), copied into the checkout
for recipes with `"overlay": true`. They are written against DevDocs' public scraper API
and have not been run against the live site from the authoring machine.
