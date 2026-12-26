// MCP server with two tools.
// - search_docs: public hybrid (vector and keyword) search over the doc_chunks table. Needs no token.
// - query_records: the signed-in user's own deploy history from the deployments table.
// Based on Supabase's "Deploy MCP servers" guide. verify_jwt is off for this function, so
// query_records checks the Supabase Auth token itself (auth.ts) and then queries as that user,
// so row level security limits it to their rows (records.ts). A bad token never blocks search_docs.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts'

import { createMcpHandler, McpServer } from 'npm:@modelcontextprotocol/server@^2.0.0'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { z } from 'npm:zod@^4.3.6'

import { getAuthInfo } from './auth.ts'
import { isHosted, searchRefusal } from './ratelimit.ts'
import { queryRecords, recordsInput } from './records.ts'

// gte-small scores even unrelated text around 0.75. In a check of 23 questions, the best match was
// 0.85 or higher for docs questions and 0.77 or lower for unrelated ones; web topics the docs do not
// cover (React hooks: 0.85) still get through. Check changes with `deno task eval:threshold`.
const MIN_SIMILARITY = 0.8

const session = new Supabase.ai.Session('gte-small')

const publishableKey =
  JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}')['default'] ?? Deno.env.get('SUPABASE_ANON_KEY')!
const supabaseUrl = Deno.env.get('SUPABASE_URL')!
// For search_docs and token checks. With only the publishable key, RLS allows reading doc_chunks and nothing else.
const supabase = createClient(supabaseUrl, publishableKey)

// Only for counting searches. The tools never read data with it, because it bypasses row level security.
const secretKey =
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}')['default'] ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const counter = isHosted(supabaseUrl) ? createClient(supabaseUrl, secretKey) : null

type Match = { title: string; heading: string | null; url: string; content: string; similarity: number }

const handler = createMcpHandler((ctx) => {
  const server = new McpServer({ name: 'supabase-docs', version: '0.1.0' })

  server.registerTool(
    'search_docs',
    {
      title: 'Search the Supabase Edge Functions docs',
      description:
        'Semantic search over the Supabase Edge Functions guides. Use it for questions about writing, configuring, ' +
        'testing, deploying or debugging Supabase Edge Functions. Returns the most relevant passages with the URL ' +
        'of their page. Cite the URL in your answer. If nothing relevant comes back, say the docs do not cover it.',
      inputSchema: z.object({
        query: z.string().min(3).max(500).describe('The question or keywords to search for'),
        limit: z.number().int().min(1).max(10).default(5).describe('How many passages to return'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      const refusal = counter && (await searchRefusal(counter, ctx.requestInfo?.headers, secretKey))
      if (refusal) return { isError: true, content: [{ type: 'text', text: refusal }] }
      const embedding = (await session.run(query, { mean_pool: true, normalize: true })) as number[]
      const { data, error } = await supabase.rpc('hybrid_search_doc_chunks', {
        // Postgres rejects text with NUL characters or unpaired surrogates.
        query_text: query.replace(/[\0\p{Surrogate}]/gu, ' '),
        query_embedding: embedding,
        match_count: limit,
        min_similarity: MIN_SIMILARITY,
      })
      if (error) throw new Error(error.message)
      const matches = (data ?? []) as Match[]
      if (matches.length === 0) {
        return { content: [{ type: 'text', text: 'No passages in the docs matched this query.' }] }
      }
      const text = matches
        .map(
          (m, i) =>
            `[${i + 1}] ${m.title}${m.heading ? ` > ${m.heading}` : ''} (similarity ${m.similarity.toFixed(2)})\n` +
            `URL: ${m.url}\n${m.content}`
        )
        .join('\n\n---\n\n')
      return { content: [{ type: 'text', text }] }
    }
  )

  server.registerTool(
    'query_records',
    {
      title: 'Query my Edge Function deployments',
      description:
        "The signed-in user's own Supabase Edge Function deploy history. Use it to see what failed, when, and with " +
        'which error code, newest first. Filter by status, function name, error code or start time. It only ever ' +
        "returns the caller's own rows, never anyone else's. To learn what an error code means, ask search_docs. " +
        'Needs a Supabase Auth access token sent as a Bearer token.',
      inputSchema: recordsInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      const auth = ctx.authInfo
      if (!auth) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                'This tool needs a signed-in user. Send a Supabase Auth access token as ' +
                '"Authorization: Bearer <token>". The token may be missing, invalid or expired.',
            },
          ],
        }
      }
      return await queryRecords(input, auth, supabaseUrl, publishableKey)
    }
  )

  return server
})

Deno.serve(async (req) => {
  const authInfo = await getAuthInfo(req, supabase)
  return handler.fetch(req, { authInfo })
})
