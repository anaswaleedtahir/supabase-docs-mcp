# supabase-docs-mcp

An MCP server on Supabase Edge Functions that lets an AI agent search the Supabase Edge Functions docs with pgvector, plus evals that measure whether the tool actually helps.

> Status: week 1 of 3. `search_docs` works locally; all 10 retrieval checks pass (see [What didn't work](#what-didnt-work)). Evals land in week 2, the CI quality gate in week 3.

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

Needs Docker (or Podman with its Docker-compatible socket), Node 20+ and Deno. The Supabase CLI is installed as a dev dependency.

```bash
npm install
deno task docs                          # downloads the guides into docs-src/, pinned to one commit

# The shared ingest token has to exist before the stack starts
echo "INGEST_TOKEN=$(openssl rand -hex 32)" > supabase/functions/.env

npx supabase start                      # applies the migration and serves `mcp` and `embed`

# .env for the ingest script: local URL, secret key, and the same token
{
  echo "SUPABASE_URL=http://127.0.0.1:54321"
  npx supabase status -o env | sed -n 's/^SECRET_KEY=/SUPABASE_SECRET_KEY=/p'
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

## Tests

```bash
deno task test:unit     # chunker, offline
deno task test:search   # retrieval checks against the local stack
```

## Results

Filled in week 2: task success with and without the tool, run-to-run variance, tokens and cost per task.

## What didn't work

- **Embedding 8 chunks per request.** Long chunks take up to 0.5s of CPU each and an edge function worker gets about 2s, so workers were killed partway through ingest. Batches of 2 work.
- **A 0.75 similarity cutoff.** gte-small scores unrelated text around 0.75, so "What is the capital of Australia?" returned a passage. Raised to 0.8.
- **Embedding only title and heading for chunks.** `"How do I set a secret for my deployed Edge Functions?"` ranked `secrets.mdx` 4th behind passages about *secret keys* because its title is `Environment variables`, while the page topic (`Set, read, and deploy Edge Function secrets.`) lived in the frontmatter `description` that the chunker dropped. Including frontmatter `description` in `embeddingText` moved `secrets.mdx` to #1.

## Data

The docs set is the Edge Functions guides from [supabase/supabase](https://github.com/supabase/supabase) (`apps/docs/content/guides/functions`), Apache-2.0.
