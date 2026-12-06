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

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`
(in CI these are repository secrets used by `.github/workflows/docsets.yml`).

## Bucket layout

- `catalog.json` - uploaded last; `Cache-Control: no-cache`.
- `docs/<doc>/<version>/<doc>@<version>-<release>.docdb` - immutable; a republish gets a new file name.
- `archive/<doc>/<version>/<release>.tar.gz` - raw DevDocs output.

Pruned versions are removed from the catalog only; their files stay in the bucket.

`archive/` must stay private. Serve only `catalog.json` and `docs/` publicly, through
the bucket's r2.dev URL or a custom domain.

## Overlay scrapers

`overlay/` holds our own DevDocs scrapers (e.g. `crispy_forms`), copied into the checkout
for recipes with `"overlay": true`. They are written against DevDocs' public scraper API
and have not been run against the live site from the authoring machine.
