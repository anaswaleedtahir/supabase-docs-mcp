#!/usr/bin/env bash
# Downloads the Edge Functions guides into docs-src/ (gitignored).
# Pinned to one commit so that search tests and evals always run against the same docs.
# Usage: scripts/fetch-docs.sh [commit]
set -euo pipefail

COMMIT="${1:-342e6e2af614f4b43a7347bd36d7195706cb86ef}"
DOCS_PATH="apps/docs/content/guides/functions"
DEST="$(cd "$(dirname "$0")/.." && pwd)/docs-src"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git -C "$tmp" init -q
git -C "$tmp" remote add origin https://github.com/supabase/supabase.git
git -C "$tmp" sparse-checkout set "$DOCS_PATH"
git -C "$tmp" fetch -q --depth 1 --filter=blob:none origin "$COMMIT"
git -C "$tmp" checkout -q FETCH_HEAD

rm -rf "$DEST"
cp -r "$tmp/$DOCS_PATH" "$DEST"
echo "Fetched $(find "$DEST" -name '*.mdx' | wc -l) pages into docs-src/ at ${COMMIT:0:12}"
