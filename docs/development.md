# Development

Start with the [local setup](../README.md#run-it-locally). This page covers everything after it.

- [Signing in for `query_records`](#signing-in-for-query_records)
- [Tests](#tests)
- [CI](#ci)
- [Hosting](#hosting)
- [Troubleshooting](#troubleshooting)

## Signing in for `query_records`

The quickest way is `deno task demo`: it creates a demo user with sample deploys and prints a ready-made connect command. The token lasts an hour; run it again for a new one. It only runs against a local stack.

To connect as another user, send their Supabase Auth access token as a Bearer token:

```bash
claude mcp add --transport http supabase-docs http://127.0.0.1:54321/functions/v1/mcp \
  --header "Authorization: Bearer <token>"
```

Get the token from `supabase.auth.signInWithPassword()` (`session.access_token`). Access tokens expire after an hour by default, so you have to replace the header when it does. OAuth sign-in for MCP clients is not implemented. Without a valid token, `query_records` returns an error that says so. `search_docs` is unaffected. Service role keys, anon keys and API keys are rejected.

## Tests

```bash
deno task test:unit     # chunker and token rules, offline
deno task test:tasks    # eval answer key against the docs, offline
deno task test:evals    # eval parser, variance stats and merge gate, offline
deno task test:search   # retrieval checks against the local stack
deno task test:records  # query_records, the demo data and the rate limit against the local stack (cleans up after itself)
```

[Evals](evals.md#method) lists the benchmark commands.

## CI

| Check | When | Cost | Fails when |
| --- | --- | --- | --- |
| `offline` | every pull request | free | types, unit tests or the eval answer key break |
| `stack` | every pull request | free | search tests or the `query_records` access rules fail, or retrieval finds fewer than 24 of 34 facts or 12 of 20 complete questions, or the replayed agent searches find fewer than 213 of 252 facts |
| `benchmark` | on demand, or when a pull request changes search or the scoring; needs an API key | about $2.30 | a task fails all 3 trials, or fewer than 90% of trials pass |

- **One miss does not fail the gate.** Model answers vary, so a task only counts as broken when it fails every trial. The real gaps in the [benchmark results](evals.md#agent-benchmark) all looked like that. Scored against those results, the gate passes the run with the tool and fails the run without it.
- **Automatic runs skip the no-tool baseline**, because changes here cannot affect it. Start the workflow by hand with `compare` on to refresh the table (about $3.80).
- `scripts/needs-benchmark.sh` decides which files trigger the paid run. Drafts and forks are never benchmarked automatically.
- The model, judge and Claude Code versions are pinned, so scores move when this repo changes.

### Running the benchmark without an API key

Without an API key, the `benchmark` job is skipped with a warning. Run the same benchmark and gate locally before merging a search change. It uses your Claude Code login, so it counts against your plan's usage limit:

```bash
deno task eval:benchmark
```

### Repository setup

Make `offline` and `stack` required checks on `main`. To run the benchmark in CI as well, add an `ANTHROPIC_API_KEY` repository secret, set a monthly spend limit on that key, and make `benchmark` required too.

## Hosting

The public server runs on its own Supabase project, so its traffic cannot touch anything else. To host a copy, create an empty project, turn off **Allow new users to sign up** in its Auth settings, and run:

```bash
npx supabase login
npx supabase link --project-ref <ref>
npx supabase db push --remote                 # tables, access rules and rate limits
echo "INGEST_TOKEN=$(openssl rand -hex 32)" > .env.hosted
npx supabase secrets set --remote=<ref> --env-file .env.hosted
npx supabase functions deploy embed mcp --remote=<ref> --use-api
```

Add `SUPABASE_URL` (`https://<ref>.supabase.co`), `SUPABASE_SECRET_KEY` and `SUPABASE_PUBLISHABLE_KEY` to `.env.hosted`, which git ignores. Then load the docs, which takes about 4 minutes:

```bash
deno run --allow-read --allow-net --allow-env --env-file=.env.hosted scripts/ingest.ts docs-src
```

- **Search limits** are 60 an hour per caller and 5,000 a day in total, set in `supabase/functions/mcp/ratelimit.ts`. They are off on a local stack.
- **Check the result** with `MCP_URL=https://<ref>.supabase.co/functions/v1/mcp deno task eval:retrieval`. It uses 24 of your 60 searches. `eval:replay` sends 133, so it only works locally.
- **A daily check** (`.github/workflows/hosted.yml`) runs one search on the public server and fails if the right passage does not come back. Run it yourself with `scripts/check-hosted.sh`, for example to wake the server before a demo.
- **Merging does not deploy.** After a change to a function, a migration or the docs, run the matching command again.

## Troubleshooting

**`permission denied for table`** on a hosted project. Unlike a local stack, hosted projects may not give the API roles access to new tables. Grant it in the migration.

**`BOOT_ERROR` on SELinux.** On Fedora and other SELinux systems, functions fail with `BOOT_ERROR` ("failed to determine entrypoint") until containers may read the functions folder:

```bash
chcon -R -t container_file_t supabase/functions
```

**Podman.** It works in place of Docker through its Docker-compatible socket.
