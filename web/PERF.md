<!-- Copyright (C) Oleg Shparber, et al. <https://zealdocs.org> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# M6 — Search performance hardening

`zealScore` is a JS UDF called once per row across the JS↔WASM boundary. On the
naive full scan (`SELECT … zealScore(?, name) … WHERE score > 0`) every row in
the docset pays that boundary cost — ~3–4× native — so a 50k-symbol docset is
~1s (SPEC §5 "Performance note"). M6 has **two independent mitigations**:

1. **LIKE-subsequence pre-filter** (pure JS, shipped in `web/search.mjs`) —
   shrink the candidate set in SQL before fuzzy ranking.
2. **Custom sqlite-wasm build with a native C `zealScore`** (this doc) — remove
   the per-row JS callback entirely.

This file documents mitigation **#2** and recommends which to ship first.

---

## The per-row JS callback is the cost

In the stock build, `db.createFunction('zealScore', jsFn)` registers a JS
closure. For every candidate row, SQLite (running in WASM) calls back out into
the JS VM, marshals the two string args across the WASM↔JS boundary (copy out of
WASM linear memory, decode to a JS string), runs the DP, and marshals the double
back. The DP itself is cheap; the **boundary crossing and string marshalling,
once per row, is the tax** the table in SPEC §5 measures.

If `zealScore` is compiled **into** the WASM binary as a C function, SQLite calls
it as an in-module C call — no JS VM, no cross-boundary marshalling — at native
WASM speed. The fuzzy DP in `fuzzy.cpp` is already plain C++ with no Qt runtime
dependency in the hot path (it uses `QString`/`QChar` only for UTF-16 units and
case folding, trivially replaceable with `char16_t` + a small fold table — see
the JS port `fuzzy.mjs`, which already does exactly this).

---

## How the official sqlite-wasm build embeds a C extension

The SQLite WASM build (`ext/wasm` in the SQLite source tree) has a first-class
hook for exactly this: **`SQLITE_WASM_EXTRA_INIT`**. You drop a C file named
`sqlite3_wasm_extra_init.c` into `ext/wasm/`, define a function
`sqlite3_wasm_extra_init`, and the build's init path calls it once during
`sqlite3_initialize()`. From there you register an auto-extension that installs
`zealScore` on every new connection via `sqlite3_auto_extension` — so the JS side
never has to register the function at all.

### Concrete steps

**1. Get the SQLite source tree with the WASM build dir.**
The amalgamation (`sqlite3.c` / `sqlite3.h`) plus the WASM glue live under
`ext/wasm/` in the canonical SQLite source (the tarball or the Fossil checkout).
Pin the same version the app vendors — currently `3.53.0` (see `package.json`'s
`@sqlite.org/sqlite-wasm`). Building requires the **Emscripten SDK** (`emcc` on
`PATH`) and **GNU make** (`gmake`/`make`).

**2. Port `fuzzy.cpp` to a C extension** — `ext/wasm/zeal_fuzzy.c`:

```c
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

/* Port of Zeal::Util::Fuzzy::scoreFunction (fuzzy.cpp). Operates on UTF-16
 * code units to match QString / the JS port exactly (fuzzy.mjs). Returns the
 * fzy DP score, or -inf when hasMatch() fails, mirroring fuzzy.cpp:87. */
static double zeal_score(const char16_t *needle, const char16_t *haystack);

static void zealScoreFunc(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    if (argc != 2) { sqlite3_result_double(ctx, -1.0/0.0); return; }
    /* sqlite3_value_text16 gives UTF-16, the unit zealScore is defined over. */
    const void *n = sqlite3_value_text16(argv[0]);
    const void *h = sqlite3_value_text16(argv[1]);
    if (!n || !h) { sqlite3_result_double(ctx, -1.0/0.0); return; }
    sqlite3_result_double(ctx, zeal_score((const char16_t*)n, (const char16_t*)h));
}

/* Auto-extension entry: registers zealScore on every connection. */
int sqlite3_zealfuzzy_init(sqlite3 *db, char **pzErr,
                           const sqlite3_api_routines *pApi) {
    SQLITE_EXTENSION_INIT2(pApi);
    return sqlite3_create_function(db, "zealScore", 2,
        SQLITE_UTF16 | SQLITE_DETERMINISTIC | SQLITE_INNOCUOUS,
        0, zealScoreFunc, 0, 0);
}
```

**3. Add the init hook** — `ext/wasm/sqlite3_wasm_extra_init.c`:

```c
#include "sqlite3.h"
int sqlite3_zealfuzzy_init(sqlite3*, char**, const sqlite3_api_routines*);

/* Called once from sqlite3_initialize() because we build with
 * -DSQLITE_WASM_EXTRA_INIT=sqlite3_wasm_extra_init (see flags below). */
int sqlite3_wasm_extra_init(const char *z) {
    (void)z;
    return sqlite3_auto_extension((void(*)(void))sqlite3_zealfuzzy_init);
}
```

`sqlite3_auto_extension` makes SQLite run `sqlite3_zealfuzzy_init` automatically
on each new DB handle, so `zealScore` exists the moment a `.dsidx` is opened.

**4. Build with the extra-init flag.** The `ext/wasm` GNU makefile compiles
`sqlite3_wasm_extra_init.c` when present; you add the macro and your extension TU
to the emcc flags. The relevant additions:

```make
# define the extra-init entry point + compile our extension into the module
emcc.flags += -DSQLITE_WASM_EXTRA_INIT=sqlite3_wasm_extra_init
emcc.flags += zeal_fuzzy.c
# standard release knobs the official build already uses:
#   -Oz, -sALLOW_TABLE_GROWTH, -sEXPORTED_RUNTIME_METHODS, the OPFS/worker glue.
```

Then:

```sh
cd ext/wasm
make            # GNU make; honors SQLITE_WASM_EXTRA_INIT
# → produces jswasm/sqlite3.mjs, sqlite3.wasm (+ worker/OPFS variants)
```

Alternatively, the dockerized builder shipped with the `@sqlite.org/sqlite-wasm`
npm repo does the same with a pinned toolchain:

```sh
docker run --rm -e SQLITE_REF="version-3.53.0" \
  -v "$(pwd)/out":/out -v "$(pwd)/src/bin":/src/bin \
  sqlite-wasm-builder:env build
```

(drop `zeal_fuzzy.c` + `sqlite3_wasm_extra_init.c` into the build inputs and add
the `-DSQLITE_WASM_EXTRA_INIT` flag to its emcc flags).

**5. Drop into `web/vendor/`.** Replace the vendored `sqlite3.wasm` /
`sqlite3.mjs` (and the worker/OPFS `.js`) under `web/vendor/` with the custom
build's `jswasm/` outputs. Then **delete the JS registration** in `app.js`
(`db.createFunction('zealScore', …)`) — the native function is already present on
every connection. No query changes; `WHERE score > 0` still works.

---

## Tradeoffs

| | LIKE pre-filter (`search.mjs`) | Custom native build |
|---|---|---|
| **Effort** | done; pure JS, no toolchain | C port + emcc/Docker build, pinned to SQLite version |
| **Maintenance** | tracks stock `@sqlite.org/sqlite-wasm` upgrades for free | re-port + re-build on every SQLite bump; second source of truth for `zealScore` (must stay bit-identical to `fuzzy.mjs`) |
| **Speedup shape** | great when the query is selective (few candidates); **degrades to ~stock** on very short / low-selectivity queries that admit most rows | uniform: every row gets native scoring regardless of selectivity |
| **Correctness risk** | proven byte-identical (it only narrows the row set; `WHERE score > 0` still gates) | a *second* implementation of the matcher → divergence risk; needs its own `fuzzy_test.cpp`-style oracle |
| **Bundle** | nothing extra | a self-built WASM artifact to host and trust |

The two are **complementary**, not exclusive: the pre-filter narrows the row set
and the native function makes each remaining score cheaper. Shipping both gives
the best worst case (the native function carries the short-query case where the
pre-filter admits most rows).

---

## Recommendation: ship the pre-filter first

Ship **`search.mjs` (the LIKE pre-filter) now**, and treat the custom build as a
follow-up only if measurement on a real 50k+ docset still shows unacceptable
latency.

Why:

- **Zero new trust/maintenance surface.** It rides the stock, signed
  `@sqlite.org/sqlite-wasm` and needs no Emscripten toolchain in CI. The custom
  build adds a self-compiled WASM artifact and a second copy of `zealScore` that
  must be kept bit-identical to `fuzzy.mjs` forever.
- **Proven result-preserving.** `bench.mjs` confirms byte-identical results to
  the naive scan across short/mid/long/no-match queries, and the same module was
  re-verified directly on the real sqlite-wasm build. There is no ranking risk.
- **It captures most of the win for typical queries.** Benchmark at 50k
  (native `node:sqlite`, best-of-5):

  | query | hits | candidates | naive | prefilter | speedup |
  |-------|-----:|-----------:|------:|----------:|--------:|
  | short prefix (`ge`) | 1000 | 5844 | 124 ms | 92 ms | 1.35× |
  | mid (`getbuf`) | 170 | 170 | 47 ms | 8 ms | 5.9× |
  | long (`createcontext`) | 150 | 150 | 48 ms | 10 ms | 4.9× |
  | camel/sep (`netGetBuf`) | 10 | 10 | 42 ms | 7 ms | 6.3× |
  | no-match (`zzqxv`) | 0 | 0 | 38 ms | 5 ms | 7.4× |

  Real interactive queries are typically ≥3 chars and selective, landing in the
  5–7× column. The weak case is the ≤2-char query, where the subsequence admits
  most of the corpus — but those queries are also the ones the app already
  handles specially (short queries browse / use the LIKE fallback path per
  SPEC §6, and debouncing means the user is mid-type).

The custom native build is the right long-term answer to the **short-query
worst case** (uniform native scoring regardless of selectivity), but it is a
toolchain + maintenance commitment that should be justified by a measurement the
pre-filter can't satisfy — not taken on speculatively.

---

### Sources

- [SQLite User Forum — Building custom extensions into a WASM distribution of SQLite](https://sqlite.org/forum/info/1e1c04f3ed1bc96b)
- [SQLite — `ext/wasm/GNUmakefile`](https://sqlite.org/src/file/ext/wasm/GNUmakefile) and [`ext/wasm/api/sqlite3-wasm.c`](https://sqlite.org/src/doc/tip/ext/wasm/api/sqlite3-wasm.c)
- [llimllib/wasm_sqlite_with_stats — embedding C extensions via `SQLITE_EXTRA_INIT` + `sqlite3_auto_extension`](https://github.com/llimllib/wasm_sqlite_with_stats)
- [`@sqlite.org/sqlite-wasm` README — dockerized build](https://github.com/sqlite/sqlite-wasm/blob/main/README.md)
- [Quasilinear Musings — SQLite WASM with custom extensions](https://www.timlrx.com/blog/sqlite-wasm-with-custom-extensions/)
