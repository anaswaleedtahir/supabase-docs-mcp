// MCP server with one tool, search_docs, over the doc_chunks table.
// Based on Supabase's "Deploy MCP servers" guide (public server, no auth in week 1).
import 'jsr:@supabase/functions-js/edge-runtime.d.ts'

import { createMcpHandler, McpServer } from 'npm:@modelcontextprotocol/server@^2.0.0'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { z } from 'npm:zod@^4.3.6'

// gte-small scores even unrelated text around 0.75. In a check of 23 questions, the best match was
// 0.85 or higher for docs questions and 0.77 or lower for unrelated ones; web topics the docs do not
// cover (React hooks: 0.85) still get through. Tune this further with the week 2 evals.
const MIN_SIMILARITY = 0.8

const session = new Supabase.ai.Session('gte-small')

const publishableKey =
  JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}')['default'] ?? Deno.env.get('SUPABASE_ANON_KEY')!
// The publishable key goes through RLS, which only allows reading doc_chunks.
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, publishableKey)

type Match = { title: string; heading: string | null; url: string; content: string; similarity: number }

const handler = createMcpHandler(() => {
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
      const embedding = (await session.run(query, { mean_pool: true, normalize: true })) as number[]
      const { data, error } = await supabase.rpc('match_doc_chunks', {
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

  return server
})

Deno.serve((req) => handler.fetch(req))
