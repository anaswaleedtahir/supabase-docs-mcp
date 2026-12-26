# Supabase Docs MCP Server

[![CI](https://github.com/anaswaleedtahir/supabase-docs-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/anaswaleedtahir/supabase-docs-mcp/actions/workflows/ci.yml)

An [MCP](https://modelcontextprotocol.io) server that lets AI agents search the Supabase Edge Functions docs and gives signed-in users access to their own deploy records. It runs on Supabase Edge Functions with pgvector, and comes with a benchmark that measures whether the tool actually helps.

**Result:** with the search tool, Claude Sonnet passed 98.6% of benchmark trials, up from 87.5% without it.

| 24 questions, 3 trials each | Without the tool | With the tool |
| --- | --- | --- |
| Trials passed | 87.5% (63/72) | **98.6% (71/72)** |
| Required facts in the answer | 88.2% | **99.0%** |
| Said so when the docs have no answer | 100% | 100% |
| Average cost per question | **$0.011** | $0.022 |

The whole gain comes from 3 of the 24 questions, so treat its size as a rough estimate. It was measured before search also matched keywords, and has not been rerun since. [Full results and method](docs/evals.md).

## Try it

A public copy of `search_docs` is online. No account or setup is needed:

```bash
claude mcp add --transport http supabase-docs https://bsnlyezmihycaeuvrinh.supabase.co/functions/v1/mcp
```

Then ask Claude Code something like *"Which outgoing ports are blocked in Supabase Edge Functions?"* Any other MCP client that supports HTTP works with the same URL. It allows 60 searches an hour per caller. To try `query_records` too, [run it locally](#run-it-locally).

## Example

One of those three questions, with answers shortened from the benchmark:

> I added an `.npmrc` to my edge function's folder to install a private npm package, but it seems to be ignored. What else does the folder need?

| | Answer |
| --- | --- |
| Without the tool | "Nothing else is required in the folder for the `.npmrc` to be picked up." (wrong) |
| With the tool | "Your function's folder also needs a **`deno.json` or `package.json`** file. It can be empty. Without one, the `.npmrc` is ignored." (correct, with a link to the [docs page](https://supabase.com/docs/guides/functions/dependencies)) |

## Tools

| Tool | What it does | Access |
| --- | --- | --- |
| `search_docs` | Semantic search over the Edge Functions guides. Returns passages with their page URL, so the agent can cite them. | Public |
| `query_records` | The user's own rows in a `deployments` table: what failed, when, and with which error code. Filters by status, function, error code and time. | Supabase Auth token |

Both are read-only, and they work together. With the [demo data](#try-both-tools), Claude Sonnet answered *"Why did my last Edge Function deploy fail, and how do I fix it?"* in two calls:

1. `query_records` found the last failed deploy: `send-receipt`, with `BOOT_ERROR`.
2. `search_docs` found what `BOOT_ERROR` means, its common causes and how to track it down.

## How it works

```mermaid
flowchart LR
  client["MCP client<br/>(Claude Code, Cursor)"] -->|HTTP| mcp["Edge Function: mcp"]
  mcp -->|"search_docs<br/>gte-small embedding + keywords"| chunks[("doc_chunks<br/>pgvector, full-text")]
  mcp -->|"query_records<br/>as the signed-in user"| deployments[("deployments<br/>row level security")]
  docs["Docs (MDX)"] --> ingest["ingest.ts<br/>split by heading"]
  ingest -->|HTTP| embed["Edge Function: embed<br/>gte-small"]
  ingest -->|"upsert changed chunks"| chunks
```

- **Search:** results are ranked by meaning and by shared words, with rare words counting for more, and the two rankings are combined. Embeddings are created inside the Edge Functions, so there is no external embedding API or key. Re-running ingest only embeds chunks that changed.
- **Access control:** `query_records` verifies the token, then queries Postgres as that user, so row level security decides which rows come back. The tool accepts no SQL and no user ID, and rejects service role keys.
- **Public access:** the hosted copy limits searches per caller and per day. It stores a keyed hash of the caller's address, not the address itself.
- **Quality checks:** every pull request runs the unit, search and access tests on a fresh Supabase stack, and fails if search finds fewer facts than it does today. These checks make no model calls, so they are free.

**Built with** TypeScript, Deno, Supabase Edge Functions, PostgreSQL, pgvector, the MCP TypeScript SDK and GitHub Actions.

## Run it locally

You need Docker, Node 20+ and [Deno](https://deno.com).

```bash
git clone https://github.com/anaswaleedtahir/supabase-docs-mcp.git
cd supabase-docs-mcp
npm install
deno task docs                          # download the guides, pinned to one commit

# This token has to exist before the stack starts
echo "INGEST_TOKEN=$(openssl rand -hex 32)" > supabase/functions/.env
npx supabase start

# Local URL and keys for the ingest script and tests
{
  echo "SUPABASE_URL=http://127.0.0.1:54321"
  npx supabase status -o env | sed -n \
    -e 's/^SECRET_KEY=/SUPABASE_SECRET_KEY=/p' \
    -e 's/^PUBLISHABLE_KEY=/SUPABASE_PUBLISHABLE_KEY=/p'
  cat supabase/functions/.env
} > .env

deno task ingest                        # embed the docs and load them into Postgres
```

Connect Claude Code (if you added the public server above, run `claude mcp remove supabase-docs` first):

```bash
claude mcp add --transport http supabase-docs http://127.0.0.1:54321/functions/v1/mcp
```

### Try both tools

`query_records` needs a signed-in user with some deploys. This command creates a demo user with sample data and prints the command that connects Claude Code as that user:

```bash
deno task demo
```

[docs/development.md](docs/development.md) covers `query_records` tokens, tests, CI, hosting and troubleshooting.

## What I learned

- **Test search with what agents actually type.** One change found more facts for the 24 benchmark questions (24 of 34, up from 22) but fewer for the 133 searches agents had really sent (192 of 252, down from 203). I dropped it and made those searches a free CI check.
- **Check the judge too.** The first LLM judge marked four correct answers as failures. Reading every failure by hand caught it, and led to a clearer rubric and a stronger judge model.
- **A similarity cutoff can't tell what the docs leave out.** It blocks off-topic questions, but a question about Edge Functions that the docs don't answer scores as high as one they do. The agent has to notice.

More in [what didn't work](docs/evals.md#what-didnt-work).

## Limitations

- The public server is a demo with no uptime promise. Sign-ups are off, so `query_records` only works locally.
- It covers only the Edge Functions guides, pinned to one commit.
- The benchmark is small and uses one model, and it tests `search_docs` only. `query_records` is covered by access tests instead.
- `query_records` reads sample data. Nothing copies real deploys from Supabase into the `deployments` table yet.
- `query_records` needs a token pasted into the client config. OAuth sign-in is not implemented.

## Project layout

```
supabase/functions/mcp/     the MCP server: tools, token check, records query
supabase/functions/embed/   embeds text during ingest
supabase/migrations/        tables, vector index and row level security
scripts/                    docs download, chunking, ingest, demo data and CI setup
evals/                      benchmark questions, runner, judge and merge gate
tests/                      unit, search and access tests
```

## License

[MIT](LICENSE). The docs come from [supabase/supabase](https://github.com/supabase/supabase) (Apache-2.0) and are downloaded during setup, not stored here. This is an independent project, not affiliated with Supabase.
