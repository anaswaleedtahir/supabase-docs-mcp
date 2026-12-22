import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { evaluateGate, type TrialGrade } from '../evals/types.ts'

const IDS = Array.from({ length: 24 }, (_, i) => `task-${i}`)

// All tasks pass 3 of 3, except the pass counts given here.
function grades(passes: Record<string, number> = {}, mode: 'with' | 'without' = 'with'): TrialGrade[] {
  return IDS.flatMap((taskId) =>
    [1, 2, 3].map((trial) => ({
      taskId, trial, mode, kind: 'lookup' as const, passed: trial <= (passes[taskId] ?? 3),
      factsPassed: 0, factsTotal: 1, factGrades: [], reason: 'because', citedPages: [], citedExpectedPage: false,
    }))
  )
}

Deno.test('a clean run passes', () => {
  assertEquals(evaluateGate(grades(), IDS), { passed: true, passRate: 1, problems: [], flaky: [] })
})

Deno.test('a task that misses one or two trials is reported but does not block', () => {
  const r = evaluateGate(grades({ 'task-1': 2, 'task-2': 1 }), IDS)
  assert(r.passed)
  assertEquals(r.flaky, ['task-1', 'task-2'])
})

Deno.test('a task that fails every trial blocks', () => {
  const r = evaluateGate(grades({ 'task-5': 0 }), IDS)
  assert(!r.passed)
  assertStringIncludes(r.problems[0], 'task-5: failed all 3 trials')
})

Deno.test('many small misses block through the pass rate', () => {
  const r = evaluateGate(grades(Object.fromEntries(IDS.slice(0, 8).map((id) => [id, 2]))), IDS)
  assert(!r.passed)
  assertStringIncludes(r.problems[0], 'below 90%')
})

Deno.test('missing trials, missing tasks and an empty run never pass', () => {
  assert(!evaluateGate(grades().filter((g) => g.trial < 3), IDS).passed)
  assert(!evaluateGate(grades().filter((g) => g.taskId !== 'task-0'), IDS).passed)
  assert(!evaluateGate([], IDS).passed)
})

Deno.test('trials without the tool are ignored', () => {
  assert(evaluateGate([...grades(), ...grades({ 'task-3': 0 }, 'without')], IDS).passed)
  assert(!evaluateGate(grades({}, 'without'), IDS).passed)
})
