#!/usr/bin/env bash
# Runs one real search on the public server and fails unless the right passage comes back.
# Used by .github/workflows/hosted.yml. Also handy before a demo: the first search after a quiet spell is slow.
set -euo pipefail

url="${MCP_URL:-https://bsnlyezmihycaeuvrinh.supabase.co/functions/v1/mcp}"
request='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_docs","arguments":{"query":"Which outgoing ports are blocked in Supabase Edge Functions?"}}}'

response="$(curl -sS --fail-with-body --max-time 30 --retry 3 --retry-delay 10 --retry-all-errors "$url" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$request")" || {
  echo "The server did not answer: $response" >&2
  exit 1
}
if [[ "$response" != *'ports `25` and `587` are not allowed'* ]]; then
  echo "The server answered without the expected passage: ${response:0:500}" >&2
  exit 1
fi
echo "The public server is up and search works."
