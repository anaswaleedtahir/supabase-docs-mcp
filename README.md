# supabase-docs-mcp

An MCP server on Supabase Edge Functions that lets an AI agent search the Supabase Edge Functions docs with pgvector, plus evals that measure whether the tool actually helps.

> Status: week 3 of 3. `search_docs` works locally; all 10 retrieval checks pass (see [What didn't work](#what-didnt-work)). Week 2 evals: 98.6% of trials pass with the tool vs. 87.5% without (see [Results](#results) for caveats). The [CI quality gate](#ci-quality-gate) runs on every pull request.

## What it does

- **`search_docs`**: semantic search over the Edge Functions guides (gte-small embeddings, pgvector, HNSW index). Returns passages with the page URL so the agent can cite it.
- **`query_records`**: the signed-in user's own Edge Function deploy history (what failed, when, and with which error code), read from the `deployments` table. It needs a Supabase Auth access token. The function queries as that user, so row level security returns only their rows. Filters: `status`, `function_name`, `error_code`, `since` and `limit`. `search_docs` stays public and works with no token.

## Architecture

```
MCP client (Claude Code, Cursor) ──HTTP──▶ Edge Function `mcp` ──rpc──▶ Postgres: doc_chunks (pgvector)
                                              │
                                              └── Supabase.ai gte-small (query embedding)
scripts/ingest.ts ──▶ Edge Function `embed` ──▶ upsert into doc_chunks
```

## Run it locally

Needs Docker (or Podman with its Docker-compatible socket), Node 20+ and Deno. The Supabase CLI is installed as a dev dependency.

```bash
npm install
deno task docs                          # downloads the guides into docs-src/, pinned to one commit

# The shared ingest token has to exist before the stack starts
echo "INGEST_TOKEN=$(openssl rand -hex 32)" > supabase/functions/.env

npx supabase start                      # applies the migration and serves `mcp` and `embed`

# .env for the ingest script and tests: local URL, secret and publishable keys, and the same token
{
  echo "SUPABASE_URL=http://127.0.0.1:54321"
  npx supabase status -o env | sed -n -e 's/^SECRET_KEY=/SUPABASE_SECRET_KEY=/p' -e 's/^PUBLISHABLE_KEY=/SUPABASE_PUBLISHABLE_KEY=/p'
  cat supabase/functions/.env
} > .env

deno task ingest                        # loads docs-src/ into doc_chunks; re-runs skip unchanged chunks
```

On Fedora and other SELinux systems, functions fail with `BOOT_ERROR` ("failed to determine entrypoint") until containers may read the functions folder:

```bash
chcon -R -t container_file_t supabase/functions
```

Then point an MCP client at `http://127.0.0.1:54321/functions/v1/mcp`, for example:

```bash
claude mcp add --transport http supabase-docs http://127.0.0.1:54321/functions/v1/mcp
```

## Calling `query_records` with a token

`query_records` only works for a signed-in user. Send a Supabase Auth access token as a Bearer token:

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
deno task test:records  # query_records against the local stack (creates and deletes two test users)
```

## Evals

`evals/tasks.json` holds 24 questions: 8 lookups, 8 troubleshooting, 4 that need more than one page, and 4 the docs do not cover. Each answer is a list of facts with exact quotes from the pinned docs verified by `test:tasks`.

```bash
deno task eval:retrieval                                # word-for-word search_docs baseline (no LLM)
deno task eval:replay                                   # the same check on searches agents really sent (no LLM)
deno task eval:threshold                                # MIN_SIMILARITY sweep across covered, uncovered, and off-topic queries
deno task eval:run --trials=3 --model=sonnet            # runs all 24 tasks without vs. with search_docs via `claude -p`
deno task eval:grade                                    # grades the latest run in evals/results/ and prints accuracy, variance, tokens & cost
```

## Results

**Retrieval baseline** (top 5, cutoff 0.8): 22 of 34 facts found; 10 of 20 answerable questions had every fact.

**Replayed agent searches** (each at the limit the agent chose): 203 of 252 facts found. Agents reword the questions, so `evals/agent-searches.json` keeps the 133 different searches they sent in two benchmark runs, each checked against every fact its task needs. The list is fixed, so scores stay comparable. It leans towards the search that was live in those runs, so when this check and the benchmark disagree, trust the benchmark.

**`MIN_SIMILARITY` sweep** (`deno task eval:threshold`):
- Answerable top-1 similarity: `0.859..0.949`
- In-domain uncovered top-1 similarity: `0.905..0.922` (overlaps covered questions, so abstention must come from the agent, not a cutoff)
- Off-topic top-1 similarity: `0.745..0.755` (`0.78..0.85` rejects 4/4 off-topic queries with zero recall loss, confirming `0.80`)

**Agent comparison** (2026-12-22): 24 tasks x 3 trials per mode, `claude-sonnet-5-6` at low effort, graded by `claude-sonnet-5-6`. 144 runs, no errors, $2.32 excluding the judge.

| Metric | Without tool | With `search_docs` | Delta |
| --- | --- | --- | --- |
| Overall pass rate | 87.5% (63/72) | 98.6% (71/72) | +11.1 pp |
| Fact recall (answerable) | 88.2% | 99.0% | +10.8 pp |
| Lookup pass rate | 87.5% | 100.0% | +12.5 pp |
| Troubleshoot pass rate | 87.5% | 100.0% | +12.5 pp |
| Multi-page pass rate | 75.0% | 91.7% | +16.7 pp |
| Not-covered abstention | 100.0% | 100.0% | 0.0 pp |
| Run-to-run std dev | 0.0% | 2.0% | +2.0 pp |
| Tasks passing all 3 trials | 87.5% | 95.8% | +8.3 pp |
| Avg tokens / task | 3,102 | 8,614 | +5,512 |
| Avg cost / task | $0.0107 | $0.0215 | +$0.0108 |
| Avg latency / task | 4.3s | 5.6s | +1.3s |

How to read it:

- **The whole gain is three tasks out of 24.** `bundle-size`, `npmrc-ignored` and `large-zip` failed every trial without the tool and passed every trial with it. On `npmrc-ignored` the baseline was confidently wrong ("Nothing else is required"). On `large-zip` it gave workable advice that differs from the documented approach. With so few tasks behind it, treat the size of the gain as a rough estimate.
- **The one miss with the tool** was `html-as-text`, trial 3: the agent said its searches did not return the custom-domain exception. The baseline passed that task every time.
- **No measured effect on hallucination.** Both modes abstained on every question the docs do not cover.
- **Cost doubles** and tokens go up 2.8x. Token counts include a small overhead from the Claude Code CLI itself.
- With the tool, every answerable trial cited an expected docs page. The baseline was not asked to cite, so that is not a fair comparison.

**Judge checks**: the verdicts match a hand reading of 30 trials (which also informed the rubric), a second pass over those 30 gave identical verdicts on every fact, and all 8 deliberately fabricated answers to not-covered questions were rejected.

## CI quality gate

| Check | When | Cost | Blocks a merge when |
| --- | --- | --- | --- |
| `offline` | every pull request | free | types, unit tests or the eval answer key break |
| `stack` | every pull request | free | search tests or the `query_records` access rules fail, or retrieval finds fewer than 22 of 34 facts or 10 of 20 complete questions, or the replayed agent searches find fewer than 203 of 252 facts |
| `benchmark` | on demand, or when a pull request changes search or the scoring; needs an API key | about $2.30 | a task fails all 3 trials, or fewer than 90% of trials pass |

- **One miss does not block.** Model answers vary, so a task only counts as broken when it fails every trial. The real gaps in the results above all looked like that. Scored against those results, the gate passes the run with the tool and blocks the run without it.
- **Automatic runs skip the no-tool baseline**, because changes here cannot affect it. Start the workflow by hand with `compare` on to refresh the table (about $3.80).
- `scripts/needs-benchmark.sh` decides which files trigger the paid run. Drafts and forks are never benchmarked automatically.
- The model, judge and Claude Code versions are pinned, so scores move when this repo changes.

**Without an API key**, the `benchmark` job is skipped with a warning. Run the same benchmark and gate locally before merging a search change. It uses your Claude Code login, so it counts against your plan's usage limit:

```bash
deno task eval:benchmark
```

Setup: make `offline` and `stack` required checks on `main`. To run the benchmark in CI as well, add an `ANTHROPIC_API_KEY` repository secret, set a monthly spend limit on that key, and make `benchmark` required too.

## What didn't work

- **Embedding 8 chunks per request.** Long chunks take up to 0.5s of CPU each and an edge function worker gets about 2s, so workers were killed partway through ingest. Batches of 2 work.
- **A 0.75 similarity cutoff.** gte-small scores unrelated text around 0.75, so "What is the capital of Australia?" returned a passage. Raised to 0.8, which only stops off-topic questions: questions about Edge Functions that the docs do not cover (uptime SLA, Python) score around 0.9, the same as covered ones.
- **Embedding only title and heading for chunks.** `"How do I set a secret for my deployed Edge Functions?"` ranked `secrets.mdx` 4th behind passages about *secret keys* because its title is `Environment variables`, while the page topic (`Set, read, and deploy Edge Function secrets.`) lived in the frontmatter `description` that the chunker dropped. Including frontmatter `description` in `embeddingText` moved `secrets.mdx` to #1.
- **Moving that description to the end of each chunk.** On the 24 eval questions, word for word, it found 24 of 34 facts instead of 22. But agents reword questions. Replaying the 133 different searches agents sent in two benchmark runs, it found 192 of 252 facts and the description in front found 203. The benchmark went from 71 to 70 of 72, and both misses were `secret-redeploy`, where the passage with the answer had dropped out of the results. The description stays in front.
- **A Haiku judge with a loose rubric.** It scored the baseline 81.9% instead of 87.5%: it failed two answers that did abstain, and two that were nearly identical to answers it passed. Reading every failure by hand caught it. Splitting abstention into "says it is unavailable" and "fabricates", spelling out what counts as conveying a fact, and judging with Sonnet fixed all four.

## Data

The docs set is the Edge Functions guides from [supabase/supabase](https://github.com/supabase/supabase) (`apps/docs/content/guides/functions`), Apache-2.0.
