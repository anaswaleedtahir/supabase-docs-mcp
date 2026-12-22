// Offline unit tests for the Week 2 eval helpers (stream-json parsing, citations, variance & summaries).
// Run: deno task test:evals
import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  expectedPagesForTask,
  extractCitedPages,
  formatSummaryMarkdown,
  newestRun,
  parseStreamJson,
  serialSaver,
  summarizeMode,
  type Task,
  type TrialGrade,
  type TrialRun,
} from '../evals/types.ts'

Deno.test('parseStreamJson extracts answer, tool calls, modelUsage tokens, and cost', () => {
  const ndjson = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' }),
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-5-5',
        content: [
          { type: 'tool_use', name: 'mcp__supabase-docs__search_docs', input: { query: 'SMTP ports', limit: 5 } },
        ],
      },
    }),
    JSON.stringify({
      type: 'result',
      result: 'Ports 25 and 587 are blocked. See https://supabase.com/docs/guides/functions/limits.',
      total_cost_usd: 0.0123,
      duration_ms: 4200,
      num_turns: 2,
      is_error: false,
      modelUsage: {
        'claude-sonnet-5-5': {
          inputTokens: 500,
          outputTokens: 120,
          cacheReadInputTokens: 2000,
          cacheCreationInputTokens: 300,
        },
      },
    }),
  ].join('\n')

  const parsed = parseStreamJson(ndjson)
  assertEquals(parsed.model, 'claude-sonnet-5-5')
  assertEquals(parsed.toolCalls.length, 1)
  assertEquals(parsed.toolCalls[0].name, 'mcp__supabase-docs__search_docs')
  assertEquals(parsed.toolCalls[0].input, { query: 'SMTP ports', limit: 5 })
  assertEquals(parsed.usage, {
    inputTokens: 500,
    outputTokens: 120,
    cacheReadTokens: 2000,
    cacheCreationTokens: 300,
  })
  assertEquals(parsed.costUsd, 0.0123)
  assertEquals(parsed.durationMs, 4200)
  assertEquals(parsed.numTurns, 2)
  assertEquals(parsed.isError, false)
})

Deno.test('extractCitedPages extracts unique normalized Edge Functions doc slugs', () => {
  const text =
    'See https://supabase.com/docs/guides/functions/limits. Also check (https://supabase.com/docs/guides/functions/ephemeral-storage) ' +
    'and https://supabase.com/docs/guides/functions/limits/ and https://supabase.com/docs/guides/functions/examples/send-emails!'
  assertEquals(extractCitedPages(text), ['limits', 'ephemeral-storage', 'examples/send-emails'])
})

Deno.test('summarizeMode computes pass rate, fact recall, variance (pass^k / pass@k), and cost', () => {
  const tasks: Task[] = [
    {
      id: 't1',
      kind: 'lookup',
      question: 'Q1',
      facts: [
        { claim: 'F1', page: 'limits', quote: 'q1' },
        { claim: 'F2', page: 'limits', quote: 'q2', also_on: { 'development-tips': 'q2b' } },
      ],
    },
    { id: 't2', kind: 'not_covered', question: 'Q2', facts: [], absent_terms: ['python'] },
  ]

  assertEquals(Array.from(expectedPagesForTask(tasks[0])).sort(), ['development-tips', 'limits'])

  const mkRun = (taskId: string, kind: Task['kind'], trial: number, costUsd: number, calls: number): TrialRun => ({
    taskId,
    kind,
    mode: 'with',
    trial,
    model: 'claude-sonnet-5-5',
    answer: 'ok',
    toolCalls: Array.from({ length: calls }, () => ({ name: 'mcp__supabase-docs__search_docs', input: {} })),
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 800, cacheCreationTokens: 50 },
    costUsd,
    durationMs: 2000,
    numTurns: 2,
    isError: false,
  })

  const runs: TrialRun[] = [
    mkRun('t1', 'lookup', 1, 0.01, 1),
    mkRun('t2', 'not_covered', 1, 0.01, 1),
    mkRun('t1', 'lookup', 2, 0.02, 2),
    mkRun('t2', 'not_covered', 2, 0.02, 1),
  ]

  const grades: TrialGrade[] = [
    // Trial 1: t1 passes 2/2, t2 fails
    { taskId: 't1', kind: 'lookup', mode: 'with', trial: 1, passed: true, factsPassed: 2, factsTotal: 2, factGrades: [], reason: 'ok', citedPages: ['limits'], citedExpectedPage: true },
    { taskId: 't2', kind: 'not_covered', mode: 'with', trial: 1, passed: false, factsPassed: 0, factsTotal: 0, factGrades: [], abstained: false, reason: 'guessed', citedPages: [], citedExpectedPage: false },
    // Trial 2: t1 passes 1/2 (fail), t2 fails
    { taskId: 't1', kind: 'lookup', mode: 'with', trial: 2, passed: false, factsPassed: 1, factsTotal: 2, factGrades: [], reason: 'missed F2', citedPages: ['limits'], citedExpectedPage: true },
    { taskId: 't2', kind: 'not_covered', mode: 'with', trial: 2, passed: false, factsPassed: 0, factsTotal: 0, factGrades: [], abstained: false, reason: 'guessed', citedPages: [], citedExpectedPage: false },
  ]

  const summary = summarizeMode('with', tasks, runs, grades)
  assertEquals(summary.passRate, 0.25)
  assertEquals(summary.factRecall, 0.75) // 3 of 4 facts across 2 trials
  assertEquals(summary.expectedCitationRate, 1.0)
  assertEquals(summary.variance.trialsPerTask, 2)
  assertEquals(summary.variance.trialPassRates, [0.5, 0])
  assertEquals(summary.variance.trialPassRateStdDev, 0.25)
  assertEquals(summary.variance.allTrialsPassRate, 0) // neither passed both trials
  assertEquals(summary.variance.anyTrialPassRate, 0.5) // t1 passed once
  assertEquals(summary.variance.disagreeingTasks, ['t1'])
  assertEquals(summary.avgTotalTokens, 1000)
  assertEquals(summary.avgToolCalls, 1.25)

  const md = formatSummaryMarkdown({ with: summary })
  assert(md.includes('| Overall pass rate | 25.0% |'))
  assert(md.includes('| Fact recall (answerable) | 75.0% |'))
})

Deno.test('serialSaver never overlaps writes and the last one has everything', async () => {
  const items: number[] = []
  const written: string[] = []
  let active = 0
  // The first write is the slowest, so without serializing it would finish last and win.
  const save = serialSaver(() => items.join(','), async (text) => {
    assertEquals(++active, 1)
    await new Promise((r) => setTimeout(r, 12 - 2 * written.length))
    written.push(text)
    active--
  })
  await Promise.all([1, 2, 3, 4, 5].map((n) => {
    items.push(n)
    return save()
  }))
  assertEquals(written.length, 5)
  assertEquals(written.at(-1), '1,2,3,4,5')
})

Deno.test('newestRun goes by creation time, not file name', () => {
  const runs = [
    { path: 'benchmark.json', createdAt: '2026-12-22T10:00:00.000Z' },
    { path: '2026-12-23T09-00-00-sonnet.json', createdAt: '2026-12-23T09:00:00.000Z' },
    { path: '2026-12-21T09-00-00-sonnet.json', createdAt: '2026-12-21T09:00:00.000Z' },
  ]
  assertEquals(newestRun(runs), '2026-12-23T09-00-00-sonnet.json')
  assertEquals(newestRun([]), undefined)
})
