// Asks search_docs each eval question word for word and checks whether the facts needed to answer it
// come back. No model involved: this separates "search missed it" from "the agent misused it".
// With --agent-searches it replays the searches agents really sent (evals/agent-searches.json) instead.
// Agents reword questions, so a change can help the questions and still hurt the agents.
// Needs the local stack with docs loaded. Run: deno task eval:retrieval, deno task eval:replay
// With --min-facts=N or --min-complete=N it exits 1 below that floor, which is how CI uses it.
import { parseArgs } from 'jsr:@std/cli@1/parse-args'

const MCP_URL = Deno.env.get('MCP_URL') ?? 'http://127.0.0.1:54321/functions/v1/mcp'
const LIMIT = 5 // the tool's default

interface Fact { claim: string; page: string; quote: string; also_on?: Record<string, string> }
interface Task { id: string; kind: string; question: string; facts: Fact[] }
interface AgentSearch { task: string; query: string; limit: number }

const squash = (s: string) => s.replace(/\s+/g, ' ')

async function search(query: string, limit: number): Promise<string> {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'search_docs', arguments: { query, limit } },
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
const args = parseArgs(Deno.args, { boolean: ['agent-searches'], string: ['min-facts', 'min-complete'] })
const replay = args['agent-searches']

const byId = new Map(tasks.map((t) => [t.id, t]))
const searches = replay
  ? (JSON.parse(await Deno.readTextFile('evals/agent-searches.json')) as AgentSearch[])
    .map((s) => ({ label: `${s.task}: ${s.query}`, query: s.query, limit: s.limit, facts: byId.get(s.task)!.facts }))
  : tasks.map((t) => ({ label: t.id, query: t.question, limit: LIMIT, facts: t.facts }))

let facts = 0, factsFound = 0, complete = 0, answerable = 0, rejected = 0

for (const { label, query, limit, facts: needed } of searches) {
  const text = await search(query, limit)
  if (needed.length === 0) {
    const empty = text.startsWith('No passages')
    if (empty) rejected++
    console.log(`${empty ? 'empty  ' : 'PASSAGES'} ${label}`)
    continue
  }
  const passages = text.split('\n\n---\n\n').map((p) => ({
    page: p.match(/^URL: .*\/guides\/functions\/(\S+)$/m)?.[1],
    text: squash(p),
  }))
  // Same page and same wording: a passage from the right page that lacks the fact does not count.
  const missing = needed.filter((f) =>
    ![[f.page, f.quote], ...Object.entries(f.also_on ?? {})]
      .some(([page, quote]) => passages.some((p) => p.page === page && p.text.includes(squash(quote))))
  )
  answerable++
  facts += needed.length
  factsFound += needed.length - missing.length
  if (missing.length === 0) complete++
  console.log(`${needed.length - missing.length}/${needed.length}      ${label}`)
  for (const f of missing) console.log(`           missing: ${f.claim} (${f.page})`)
}

console.log(`\nFacts found: ${factsFound}/${facts}. ${replay ? 'Searches' : 'Questions'} with every fact found: ${complete}/${answerable}.`)
if (!replay) console.log(`Uncovered questions that correctly returned nothing: ${rejected}/${tasks.length - answerable}.`)

for (const [name, value, floor] of [
  ['facts found', factsFound, args['min-facts']],
  [replay ? 'complete searches' : 'complete questions', complete, args['min-complete']],
] as const) {
  if (floor !== undefined && !(value >= Number(floor))) {
    console.error(`FAILED: ${name} ${value} is below the floor of ${floor}.`)
    Deno.exitCode = 1
  }
}
