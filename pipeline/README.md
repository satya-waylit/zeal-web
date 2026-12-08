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

## Pinned dependencies

CI runs DevDocs' scrapers (and the Go prepare step's `godoc`) in the step that holds the R2
write keys, so nothing it executes floats:

- Every action in `.github/workflows/` is pinned to a commit SHA, with the version in a comment.
- The DevDocs checkout in `docsets.yml` is pinned to a commit on its `main`. New doc releases
  arrive through DevDocs' scrapers, so they reach the catalog only after that pin moves.
- `godoc` in `prepare/go.sh` is `golang.org/x/tools/cmd/godoc@v0.1.0-deprecated`: godoc left
  `golang.org/x/tools` after v0.36.0, and that frozen module is its last release, so Renovate
  doesn't track it. The workflow sets up Go with `actions/setup-go`, and `bsdtar`
  (`libarchive-tools`), which DevDocs needs to unpack several docs' source archives.

Renovate (`renovate.json`) proposes updates for all three weekly; merge the DevDocs bump to
pick up new doc versions. The `zizmor` workflow audits `.github/` on every change to it.

## R2 environment

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (public bucket),
and optionally `R2_ARCHIVE_BUCKET` (a separate private bucket). In CI the three credentials
are secrets of the `release` environment and the two bucket names are variables there, used by `.github/workflows/docsets.yml`; until the first four are
all set, its first step fails the run and names the missing ones. The build job's timeout is
240 minutes. When `R2_ARCHIVE_BUCKET` is unset, archiving is skipped with a log
line.

### Serving: private bucket, read through the app's Worker

The bucket has no public URL (no r2.dev, no custom domain) and needs no CORS policy. The
app's Worker (`worker/index.mjs`, bound in `wrangler.jsonc`) serves `/catalog.json` and
`/docs/*.docdb` read-only from it, on the app's own origin, with the `Content-Type`,
`Cache-Control` and ETag stored on each object. Every other key is a 404, and only
`GET`/`HEAD` are allowed. Set the `release` environment's `CATALOG_URL` to the app's
address plus `/catalog.json`, e.g. `https://zeal-web.<subdomain>.workers.dev/catalog.json`.

Costs under bot traffic: on Workers Free, requests that run the script stop at the daily
request limit (Cloudflare answers 429) rather than being billed, and every R2 read goes
through the script, so R2 reads stay under that limit too. Static app files don't run the
script. If the account moves to Workers Paid, add billing alerts and a per-client rate
limit in the Worker first.

## Bucket layout

Docs bucket (`R2_BUCKET`), private, read through the app's Worker:

- `catalog.json` - `Cache-Control: no-cache`. Re-uploaded after each doc that changes it,
  right after that doc's own file, so a job that times out keeps every doc already built.
  An entry is only added once its file is uploaded, so the catalog never points at a
  missing file.
- `docs/<doc>/<version>/<doc>@<version>-<release>-f<docdbFormat>-<sha256[0:12]>.docdb` - immutable and content-addressed; a new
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

- `go` has a `prepare`: `bash "$ZEAL_PIPELINE_DIR/prepare/go.sh"`. `runPrepare` sets
  `ZEAL_PIPELINE_DIR` to `pipeline/`, since the prepare's cwd is the DevDocs checkout.
  DevDocs' Go scraper reads a local `godoc` at `http://localhost:6060/pkg/` and publishes
  under the release its scraper declares, so the script serves exactly that release:
  1. It reads `self.release = '…'` from the checkout's `lib/docs/scrapers/go.rb`, and fails
     with a clear message if the file or the line is missing.
  2. It installs that toolchain from `golang.org/dl` and runs `go<release> download`. From
     Go 1.21 the first release of a minor is spelled `X.Y.0` (`go1.21.0`); before that it is
     `X.Y` (`go1.20`). The script accepts either spelling of the declared release, and
     `go.sh --dl-name <release>` prints the name it would use.
  3. It installs `godoc` and stops any `godoc` already listening on :6060, since that one may
     serve another Go. It only stops processes named `godoc` whose own arguments include
     `-http=:6060`. If anything else still answers on the port, it fails.
  4. It starts godoc detached with `GOROOT="$(go<release> env GOROOT)"`
     (`nohup setsid ... </dev/null >/tmp/godoc.log 2>&1 &`). The redirects let the prepare
     shell exit while the server keeps running for `thor docs:generate`.
  5. It polls `/pkg/` for up to 120 s, and fails, printing the tail of `/tmp/godoc.log`, if
     it never answers.

  This was checked locally with a scratch `go.rb` declaring 1.24.0 and a godoc already
  running on the runner's own Go 1.27. The old server was stopped, and the new one runs with
  `GOROOT` set to go1.24.0's tree and serves `/pkg/`. The godoc page footer shows the godoc
  binary's own build version (the runner's Go), not the release being served. The step has
  not been run in CI yet, and the full Go scrape has not been run.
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

## Symbol index from Sphinx `objects.inv`

DevDocs indexes pages by their headings. For a Sphinx doc we scrape ourselves, that means one
entry per page. A recipe can set `"inventory"` to the site's `objects.inv` URL, with
`{release}` standing for the scraped release, as `crispy_forms` does:

    "inventory": "https://django-crispy-forms.readthedocs.io/en/{release}/objects.inv"

After the scrape, the build fetches the inventory into the scraper output (so it is archived
with it). The converter then adds every searchable object to the index: modules, classes,
functions, methods, attributes, data, and Django's `std:setting`, `std:templatetag` and
`std:templatefilter`. Each object points at its anchor on the scraped page, or at the page
itself if DevDocs' cleanup dropped the anchor. Objects on pages that weren't scraped are
skipped. Pages, labels and glossary terms stay with DevDocs' own page entries, and DevDocs'
entry wins when both name the same object at the same place.

The doc fails, and nothing is published, if the inventory can't be fetched or if its
`# Version:` doesn't match the release (equal, or one a dotted prefix of the other).
Adding `inventory` to a recipe whose version is already published takes effect at its next
release, because an unchanged release is skipped.
