# Development

Start with the [quick start](../README.md#quick-start). This page covers everything after it.

- [Signing in for `query_records`](#signing-in-for-query_records)
- [Tests](#tests)
- [CI](#ci)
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
| `stack` | every pull request | free | search tests or the `query_records` access rules fail, or retrieval finds fewer than 22 of 34 facts or 10 of 20 complete questions, or the replayed agent searches find fewer than 203 of 252 facts |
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

## Troubleshooting

**`BOOT_ERROR` on SELinux.** On Fedora and other SELinux systems, functions fail with `BOOT_ERROR` ("failed to determine entrypoint") until containers may read the functions folder:

```bash
chcon -R -t container_file_t supabase/functions
```

**Podman.** It works in place of Docker through its Docker-compatible socket.
