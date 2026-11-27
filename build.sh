#!/bin/sh
# Construit dist/thunderbird-notmuch-<version>.xpi à partir de extension/.
set -eu
cd "$(dirname "$0")"
VERSION=$(python3 -c 'import json; print(json.load(open("extension/manifest.json"))["version"])')
OUT="dist/thunderbird-notmuch-$VERSION.xpi"
mkdir -p dist
rm -f "$OUT"
(cd extension && zip -qr -X "../$OUT" . -x '*.DS_Store')
echo "$OUT"
