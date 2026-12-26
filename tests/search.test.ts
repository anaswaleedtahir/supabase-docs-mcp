// Search tests against the running local stack.
// Needs: npx supabase start, npx supabase functions serve, and the ingest script run once.
// Run: deno test --allow-net --allow-env tests/search.test.ts
import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'

const MCP_URL = Deno.env.get('MCP_URL') ?? 'http://127.0.0.1:54321/functions/v1/mcp'

async function callTool(name: string, args: Record<string, unknown>) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assertEquals(res.status, 200)
  const raw = await res.text()
  // The response may be SSE ("data: {...}") or plain JSON.
  const json = raw.includes('data:') ? raw.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : raw
  return JSON.parse(json)
}

async function search(query: string, limit = 3): Promise<string> {
  const out = await callTool('search_docs', { query, limit })
  assert(!out.error, JSON.stringify(out.error))
  return out.result.content[0].text as string
}

// Each question should find its page in the top 3 results.
const cases: [string, string][] = [
  ['How do I set a secret for my deployed Edge Functions?', 'guides/functions/secrets'],
  ['What is the maximum memory and CPU time a function can use?', 'guides/functions/limits'],
  ['My browser blocks calls to my function with a CORS error', 'guides/functions/cors'],
  ['How can I run a function every hour on a schedule?', 'guides/functions/schedule-functions'],
  ['How do I write unit tests for an Edge Function?', 'guides/functions/unit-test'],
  ['Can an Edge Function accept WebSocket connections?', 'guides/functions/websockets'],
  ['How do I query Postgres directly from a function?', 'guides/functions/connect-to-postgres'],
]

for (const [question, page] of cases) {
  Deno.test(`finds ${page} for "${question}"`, async () => {
    assertStringIncludes(await search(question), `https://supabase.com/docs/${page}`)
  })
}

// Vector search alone misses both of these passages in the top 5.
const missedByVectors: [string, string][] = [
  ['Deno.readTextFileSync works at the top of my edge function file but throws PermissionDenied inside the request handler. Why?', 'only during initial script evaluation'],
  ['I want my edge function to talk to my mail server over SMTP directly. Are any ports blocked?', 'ports `25` and `587` are not allowed'],
]

for (const [question, passage] of missedByVectors) {
  Deno.test(`finds the passage that answers "${question}"`, async () => {
    assertStringIncludes(await search(question, 5), passage)
  })
}

Deno.test('every result carries a docs URL to cite', async () => {
  const text = await search('deploy a function', 5)
  const results = text.split('\n\n---\n\n')
  assert(results.length > 0)
  for (const r of results) assertStringIncludes(r, 'URL: https://supabase.com/docs/')
})

Deno.test('an unrelated question returns no passages', async () => {
  assertEquals(await search('What is the capital of Australia?'), 'No passages in the docs matched this query.')
})

Deno.test('the server lists search_docs as a read-only tool', async () => {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })
  const raw = await res.text()
  assertStringIncludes(raw, '"search_docs"')
  assertStringIncludes(raw, '"readOnlyHint":true')
})
