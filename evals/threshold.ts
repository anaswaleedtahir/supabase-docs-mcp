// Sweeps MIN_SIMILARITY cutoffs against match_doc_chunks for all 24 eval tasks plus off-topic queries
// so MIN_SIMILARITY can be tuned empirically without redeploying the MCP function for each value.
//
// Needs the local stack with docs loaded and .env (SUPABASE_URL, SUPABASE_SECRET_KEY, INGEST_TOKEN).
// Run: deno task eval:threshold
import { createClient } from 'npm:@supabase/supabase-js@2'
import type { Task } from './types.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SECRET_KEY = Deno.env.get('SUPABASE_SECRET_KEY')!
const INGEST_TOKEN = Deno.env.get('INGEST_TOKEN')!
const LIMIT = 5
const CUTOFFS = [0.70, 0.75, 0.78, 0.80, 0.82, 0.85, 0.88, 0.90]

const OFF_TOPIC = [
  'What is the capital of Australia?',
  'How do I bake sourdough bread at home?',
  'What is the speed of light in a vacuum?',
  'Who won the 1998 FIFA World Cup?',
]

const squash = (s: string) => s.replace(/\s+/g, ' ')
const db = createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } })

async function embed(inputs: string[]): Promise<number[][]> {
  const out: number[][] = []
  for (let i = 0; i < inputs.length; i += 4) {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ingest-token': INGEST_TOKEN },
      body: JSON.stringify({ inputs: inputs.slice(i, i + 4) }),
    })
    if (!res.ok) throw new Error(`embed failed: ${res.status} ${await res.text()}`)
    out.push(...(await res.json()).embeddings)
  }
  return out
}

interface MatchRow {
  source_path: string
  content: string
  similarity: number
}

async function queryTop(embedding: number[]): Promise<MatchRow[]> {
  const { data, error } = await db.rpc('match_doc_chunks', {
    query_embedding: embedding,
    match_count: LIMIT,
    min_similarity: 0.0,
  })
  if (error) throw new Error(error.message)
  return (data ?? []) as MatchRow[]
}

const tasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
const answerable = tasks.filter((t) => t.kind !== 'not_covered')
const notCovered = tasks.filter((t) => t.kind === 'not_covered')

const allQuestions = [...tasks.map((t) => t.question), ...OFF_TOPIC]
const embeddings = await embed(allQuestions)

const taskMatches = new Map<string, MatchRow[]>()
for (let i = 0; i < tasks.length; i++) {
  taskMatches.set(tasks[i].id, await queryTop(embeddings[i]))
}
const offTopicMatches: MatchRow[][] = []
for (let i = 0; i < OFF_TOPIC.length; i++) {
  offTopicMatches.push(await queryTop(embeddings[tasks.length + i]))
}

const totalFacts = answerable.reduce((s, t) => s + t.facts.length, 0)

console.log('| Cutoff | Facts found | Complete Qs | In-domain uncovered rejected | Off-topic rejected |')
console.log('| --- | --- | --- | --- | --- |')

for (const cutoff of CUTOFFS) {
  let factsFound = 0
  let complete = 0
  for (const task of answerable) {
    const passages = (taskMatches.get(task.id) ?? [])
      .filter((m) => m.similarity >= cutoff)
      .map((m) => ({
        page: m.source_path.replace(/^guides\/functions\//, '').replace(/\.mdx?$/, ''),
        text: squash(m.content),
      }))
    const found = task.facts.filter((f) =>
      [[f.page, f.quote], ...Object.entries(f.also_on ?? {})].some(([page, quote]) =>
        passages.some((p) => p.page === page && p.text.includes(squash(quote)))
      )
    ).length
    factsFound += found
    if (found === task.facts.length) complete++
  }

  const uncoveredRejected = notCovered.filter((t) =>
    (taskMatches.get(t.id) ?? []).every((m) => m.similarity < cutoff)
  ).length
  const offTopicRejected = offTopicMatches.filter((rows) =>
    rows.every((m) => m.similarity < cutoff)
  ).length

  console.log(
    `| ${cutoff.toFixed(2)} | ${factsFound}/${totalFacts} (${((factsFound / totalFacts) * 100).toFixed(1)}%) | ${complete}/${answerable.length} | ${uncoveredRejected}/${notCovered.length} | ${offTopicRejected}/${OFF_TOPIC.length} |`,
  )
}

const topSim = (rows: MatchRow[]) => rows[0]?.similarity ?? 0
const range = (xs: number[]) => `${Math.min(...xs).toFixed(3)}..${Math.max(...xs).toFixed(3)}`

console.log('\nTop-1 similarity ranges:')
console.log(`  Answerable (${answerable.length}):      ${range(answerable.map((t) => topSim(taskMatches.get(t.id) ?? [])))}`)
console.log(`  In-domain uncovered (${notCovered.length}): ${range(notCovered.map((t) => topSim(taskMatches.get(t.id) ?? [])))}`)
console.log(`  Off-topic (${OFF_TOPIC.length}):        ${range(offTopicMatches.map(topSim))}`)
