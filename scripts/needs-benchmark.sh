#!/usr/bin/env bash
# Reads changed file paths on stdin and prints true if any can change what search_docs returns or how
# the benchmark scores it. Used by .github/workflows/benchmark.yml to avoid paying for unrelated changes.
set -euo pipefail

result=false
while IFS= read -r f; do
  case "$f" in
    supabase/functions/mcp/auth.ts | supabase/functions/mcp/records.ts) ;; # query_records only
    supabase/functions/mcp/ratelimit.ts) ;; # off on the stack the benchmark uses
    supabase/functions/mcp/* | supabase/functions/embed/*) result=true ;;
    scripts/chunk.ts | scripts/ingest.ts | scripts/fetch-docs.sh) result=true ;;
    evals/run.ts | evals/grade.ts | evals/gate.ts | evals/types.ts | evals/tasks.json) result=true ;;
    supabase/migrations/*)
      # A deleted migration cannot be inspected, so count it.
      if [ ! -f "$f" ] || grep -q 'doc_chunks' "$f"; then result=true; fi ;;
  esac
done
echo "$result"
