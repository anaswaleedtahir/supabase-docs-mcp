# supabase-docs-mcp

An MCP server on Supabase Edge Functions that lets an AI agent search the Supabase Edge Functions docs with pgvector, plus evals that measure whether the tool actually helps.

> Status: week 1 of 3. `search_docs` works locally. Evals land in week 2, the CI quality gate in week 3.

## What it does

- **`search_docs`**: semantic search over the Edge Functions guides (gte-small embeddings, pgvector, HNSW index). Returns passages with the page URL so the agent can cite it.
- **Coming in week 2**: `query_records`, a read-only tool scoped to the signed-in user through Supabase Auth and row level security.

## Architecture

```
MCP client (Claude Code, Cursor) ──HTTP──▶ Edge Function `mcp` ──rpc──▶ Postgres: doc_chunks (pgvector)
                                              │
                                              └── Supabase.ai gte-small (query embedding)
scripts/ingest.ts ──▶ Edge Function `embed` ──▶ upsert into doc_chunks
```

## Run it locally

Needs Docker, Node 20+, Deno and the Supabase CLI (installed here as a dev dependency).

```bash
npm install
npx supabase start                      # applies the migration in supabase/migrations
npx supabase functions serve            # serves `mcp` and `embed`
deno task ingest                        # loads docs-src/ into doc_chunks
```

Then point an MCP client at `http://127.0.0.1:54321/functions/v1/mcp`, for example:

```bash
claude mcp add --transport http supabase-docs http://127.0.0.1:54321/functions/v1/mcp
```

## Tests

```bash
deno task test:unit     # chunker, offline
deno task test:search   # retrieval checks against the local stack
```

## Results

Filled in week 2: task success with and without the tool, run-to-run variance, tokens and cost per task.

## What didn't work

Filled in as I go.

## Data

The docs set is the Edge Functions guides from [supabase/supabase](https://github.com/supabase/supabase) (`apps/docs/content/guides/functions`), Apache-2.0.
