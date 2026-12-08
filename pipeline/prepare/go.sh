#!/usr/bin/env bash
# Copyright (c) 2026 Waylit
# SPDX-License-Identifier: MIT
#
# prepare for the go recipe. DevDocs' Go scraper reads a local godoc at
# http://localhost:6060/pkg/ and publishes under the release its scraper
# declares, so the godoc must serve THAT Go release's standard library, not
# whatever Go the runner happens to have:
#
#   1. read `self.release = '…'` from the checkout's lib/docs/scrapers/go.rb;
#   2. install that exact toolchain (golang.org/dl/go<release>) and download it;
#   3. stop any godoc already on :6060 (it may serve another GOROOT) and start a
#      fresh one, detached with its stdio redirected, with GOROOT set to the
#      downloaded toolchain;
#   4. wait up to 120s for /pkg/ to answer.
#
# Run by pipeline/build.mjs runPrepare with the DevDocs checkout as cwd:
#   bash "$ZEAL_PIPELINE_DIR/prepare/go.sh"
# `go.sh --dl-name <release>` only prints the golang.org/dl command name.
set -euo pipefail

PORT=6060
LOG=/tmp/godoc.log

# golang.org/dl names: from Go 1.21 the first release of a minor is X.Y.0
# (go1.21.0); before that it is X.Y (go1.20). Accept either spelling of the
# declared release and map it to the name that exists.
dl_name() {
    local rel=$1 major minor patch
    if [[ ! $rel =~ ^([0-9]+)\.([0-9]+)(\.([0-9]+))?$ ]]; then
        echo "go.sh: unsupported Go release '$rel'" >&2
        return 1
    fi
    major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[4]}
    if (( major == 1 && minor < 21 )); then
        [[ -z $patch || $patch == 0 ]] && echo "go$major.$minor" || echo "go$major.$minor.$patch"
    else
        echo "go$major.$minor.${patch:-0}"
    fi
}

if [[ ${1:-} == --dl-name ]]; then dl_name "${2:?release}"; exit; fi

SCRAPER=lib/docs/scrapers/go.rb
if [[ ! -f $SCRAPER ]]; then
    echo "go.sh: $SCRAPER not found in $(pwd); run from the DevDocs checkout" >&2
    exit 1
fi
RELEASE=$(sed -nE "s/^[[:space:]]*self\.release[[:space:]]*=[[:space:]]*['\"]([^'\"]+)['\"].*/\1/p" "$SCRAPER" | head -n 1)
if [[ -z $RELEASE ]]; then
    echo "go.sh: could not read self.release from $SCRAPER" >&2
    exit 1
fi
NAME=$(dl_name "$RELEASE")
echo "go.sh: DevDocs declares Go $RELEASE; serving $NAME"

GOBIN_DIR="$(go env GOPATH)/bin"
go install "golang.org/dl/$NAME@latest"
"$GOBIN_DIR/$NAME" download
GOROOT_REL="$("$GOBIN_DIR/$NAME" env GOROOT)"
[[ -d $GOROOT_REL/src ]] || { echo "go.sh: $NAME has no GOROOT/src at $GOROOT_REL" >&2; exit 1; }
# godoc left golang.org/x/tools after v0.36.0; its final release is this frozen module.
go install golang.org/x/tools/cmd/godoc@v0.1.0-deprecated
GODOC="$GOBIN_DIR/godoc"

# Always start fresh: a godoc left on the port may serve another GOROOT. Only
# processes actually named godoc whose own argv has -http=:$PORT are stopped
# (not `pkill -f`, which also matches any shell whose command line merely
# mentions that text).
for pid in $(pgrep -x godoc || true); do
    if tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q -- "-http=:$PORT\b"; then
        kill "$pid" 2>/dev/null || true
    fi
done
for _ in $(seq 1 20); do
    curl -sf "http://localhost:$PORT/" >/dev/null || break
    sleep 0.5
done
if curl -sf "http://localhost:$PORT/" >/dev/null; then
    echo "go.sh: something else still answers on :$PORT; free the port" >&2
    exit 1
fi

GOROOT="$GOROOT_REL" nohup setsid "$GODOC" -http=:$PORT </dev/null >"$LOG" 2>&1 &
for _ in $(seq 1 120); do
    if curl -sf "http://localhost:$PORT/pkg/" >/dev/null; then
        echo "go.sh: godoc serving $GOROOT_REL on :$PORT"
        exit 0
    fi
    sleep 1
done
echo "go.sh: godoc did not answer on :$PORT within 120s" >&2
tail -n 50 "$LOG" >&2
exit 1
