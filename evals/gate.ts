// Decides whether a graded run is good enough to merge. Exits 1 if not.
// Usage: deno task eval:gate evals/results/<run>.graded.json
import { evaluateGate, type GradedRunFile, type Task } from './types.ts'

const path = Deno.args[0]
if (!path) {
  console.error('Usage: deno task eval:gate <run>.graded.json')
  Deno.exit(2)
}
const graded: GradedRunFile = JSON.parse(await Deno.readTextFile(path))
const tasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
const { passed, passRate, problems, flaky } = evaluateGate(graded.grades, tasks.map((t) => t.id))

console.log(`## Benchmark gate: ${passed ? 'passed' : 'FAILED'}\n`)
console.log(`Pass rate with \`search_docs\`: ${(passRate * 100).toFixed(1)}%`)
for (const p of problems) console.log(`- ${p}`)
if (flaky.length > 0) console.log(`\nPassed some trials and failed others (not blocking): ${flaky.join(', ')}`)
if (!passed) Deno.exit(1)
