// Checks the eval answer key against the pinned docs, so a wrong quote or a moved page fails here
// and not as a confusing eval score. Needs docs-src/ (deno task docs). Run: deno task test:tasks
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { walk } from 'jsr:@std/fs@1/walk'

interface Fact { claim: string; page: string; quote: string; also_on?: Record<string, string> }
interface Task {
  id: string
  kind: 'lookup' | 'troubleshoot' | 'multi_page' | 'not_covered'
  question: string
  facts: Fact[]
  absent_terms?: string[]
}

const tasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
const squash = (s: string) => s.replace(/\s+/g, ' ')

const docs = new Map<string, string>()
for await (const entry of walk('docs-src', { exts: ['.mdx'] })) {
  const page = entry.path.replaceAll('\\', '/').replace(/^docs-src\//, '').replace(/\.mdx$/, '')
  docs.set(page, squash(await Deno.readTextFile(entry.path)))
}

Deno.test('task ids are unique and every kind is present', () => {
  assertEquals(new Set(tasks.map((t) => t.id)).size, tasks.length)
  assertEquals(new Set(tasks.map((t) => t.kind)).size, 4)
})

Deno.test('every agent search belongs to an answerable task and is a valid tool call', async () => {
  const searches: { task: string; query: string; limit: number }[] = JSON.parse(await Deno.readTextFile('evals/agent-searches.json'))
  const answerable = new Set(tasks.filter((t) => t.facts.length > 0).map((t) => t.id))
  assertEquals(new Set(searches.map((s) => `${s.task} ${s.query}`)).size, searches.length)
  for (const s of searches) {
    assert(answerable.has(s.task), `unknown or not_covered task: ${s.task}`)
    assert(s.query.length >= 3 && s.query.length <= 500, `query length: ${s.query}`)
    assert(Number.isInteger(s.limit) && s.limit >= 1 && s.limit <= 10, `limit ${s.limit}: ${s.query}`)
  }
})

for (const task of tasks) {
  Deno.test(`answer key for ${task.id} matches the docs`, () => {
    assertEquals(task.facts.length === 0, task.kind === 'not_covered')
    for (const fact of task.facts) {
      for (const [page, quote] of [[fact.page, fact.quote], ...Object.entries(fact.also_on ?? {})]) {
        assert(docs.get(page)?.includes(squash(quote)), `quote not found on ${page}: ${quote}`)
      }
    }
    if (task.kind !== 'not_covered') return
    assert(task.absent_terms?.length, 'a not_covered task needs absent_terms')
    for (const term of task.absent_terms) {
      for (const [page, text] of docs) {
        assert(!text.toLowerCase().includes(term), `"${term}" does appear on ${page}`)
      }
    }
  })
}
