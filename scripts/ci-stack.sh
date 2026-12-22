#!/usr/bin/env bash
# Starts a local Supabase stack from nothing and loads the docs. For CI: it overwrites .env.
# Needs Docker, Node, Deno, `npm ci`, and docs-src/ (deno task docs).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${CI:-}" != "true" ]; then
  echo "Refusing to run outside CI: this overwrites .env. See the README for local setup." >&2
  exit 1
fi

# The token has to exist before the stack starts.
echo "INGEST_TOKEN=$(openssl rand -hex 32)" > supabase/functions/.env
# Leave out the services no test uses. Keys are printed on start, so keep them out of the log.
npx supabase start -x studio,imgproxy,realtime,storage-api,mailpit,logflare,vector,postgres-meta,supavisor > /dev/null

status="$(npx supabase status -o env 2> /dev/null)"
{
  sed -n -e 's/^API_URL=/SUPABASE_URL=/p' -e 's/^SECRET_KEY=/SUPABASE_SECRET_KEY=/p' \
    -e 's/^PUBLISHABLE_KEY=/SUPABASE_PUBLISHABLE_KEY=/p' <<< "$status"
  cat supabase/functions/.env
} > .env
for key in SUPABASE_URL SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY INGEST_TOKEN; do
  grep -q "^$key=..*" .env || { echo "$key is missing from supabase status" >&2; exit 1; }
done

deno task ingest | tail -n 1
