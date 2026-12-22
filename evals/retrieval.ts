// Asks search_docs each eval question word for word and checks whether the facts needed to answer it
// come back. No model involved: this separates "search missed it" from "the agent misused it".
// Needs the local stack with docs loaded. Run: deno task eval:retrieval
// With --min-facts=N or --min-complete=N it exits 1 below that floor, which is how CI uses it.
import { parseArgs } from 'jsr:@std/cli@1/parse-args'

const MCP_URL = Deno.env.get('MCP_URL') ?? 'http://127.0.0.1:54321/functions/v1/mcp'
const LIMIT = 5 // the tool's default

interface Fact { claim: string; page: string; quote: string; also_on?: Record<string, string> }
interface Task { id: string; kind: string; question: string; facts: Fact[] }

const squash = (s: string) => s.replace(/\s+/g, ' ')

async function search(query: string): Promise<string> {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'search_docs', arguments: { query, limit: LIMIT } },
    }),
  })
  const raw = await res.text()
  if (!res.ok) throw new Error(`search failed: ${res.status} ${raw}`)
  const line = raw.split('\n').find((l) => l.startsWith('data:'))
  const out = JSON.parse(line ? line.slice(5) : raw)
  if (out.error || out.result.isError) throw new Error(`search failed: ${JSON.stringify(out)}`)
  return out.result.content[0].text
}

const tasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
let facts = 0, factsFound = 0, complete = 0, answerable = 0, rejected = 0

for (const task of tasks) {
  const text = await search(task.question)
  if (task.facts.length === 0) {
    const empty = text.startsWith('No passages')
    if (empty) rejected++
    console.log(`${empty ? 'empty  ' : 'PASSAGES'} ${task.id}`)
    continue
  }
  const passages = text.split('\n\n---\n\n').map((p) => ({
    page: p.match(/^URL: .*\/guides\/functions\/(\S+)$/m)?.[1],
    text: squash(p),
  }))
  // Same page and same wording: a passage from the right page that lacks the fact does not count.
  const missing = task.facts.filter((f) =>
    ![[f.page, f.quote], ...Object.entries(f.also_on ?? {})]
      .some(([page, quote]) => passages.some((p) => p.page === page && p.text.includes(squash(quote))))
  )
  answerable++
  facts += task.facts.length
  factsFound += task.facts.length - missing.length
  if (missing.length === 0) complete++
  console.log(`${task.facts.length - missing.length}/${task.facts.length}      ${task.id}`)
  for (const f of missing) console.log(`           missing: ${f.claim} (${f.page})`)
}

console.log(`\nFacts found: ${factsFound}/${facts}. Questions with every fact found: ${complete}/${answerable}.`)
console.log(`Uncovered questions that correctly returned nothing: ${rejected}/${tasks.length - answerable}.`)

const floors = parseArgs(Deno.args, { string: ['min-facts', 'min-complete'] })
for (const [name, value, floor] of [
  ['facts found', factsFound, floors['min-facts']],
  ['complete questions', complete, floors['min-complete']],
] as const) {
  if (floor !== undefined && !(value >= Number(floor))) {
    console.error(`FAILED: ${name} ${value} is below the floor of ${floor}.`)
    Deno.exitCode = 1
  }
}
