// Shared types, stream-json parsing, citation checks, and metrics aggregation for Week 2 evals.

export interface Fact {
  claim: string
  page: string
  quote: string
  also_on?: Record<string, string>
}

export type TaskKind = 'lookup' | 'troubleshoot' | 'multi_page' | 'not_covered'

export interface Task {
  id: string
  kind: TaskKind
  question: string
  facts: Fact[]
  absent_terms?: string[]
}

export type EvalMode = 'without' | 'with'

export interface ToolCall {
  name: string
  input: Record<string, unknown>
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

export interface TrialRun {
  taskId: string
  kind: TaskKind
  mode: EvalMode
  trial: number
  model: string
  answer: string
  toolCalls: ToolCall[]
  usage: TokenUsage
  costUsd: number
  durationMs: number
  numTurns: number
  isError: boolean
  error?: string
}

export interface EvalRunFile {
  createdAt: string
  model: string
  effort: string
  trials: number
  modes: EvalMode[]
  mcpUrl: string
  taskIds: string[]
  runs: TrialRun[]
}

export interface FactGrade {
  factIndex: number
  pass: boolean
  reason: string
}

export interface TrialGrade {
  taskId: string
  kind: TaskKind
  mode: EvalMode
  trial: number
  passed: boolean
  factsPassed: number
  factsTotal: number
  factGrades: FactGrade[]
  abstained?: boolean
  reason: string
  citedPages: string[]
  citedExpectedPage: boolean
}

export interface GradedRunFile {
  runFile: string
  gradedAt: string
  judgeModel: string
  grades: TrialGrade[]
  summaries: Partial<Record<EvalMode, ModeSummary>>
}

export interface KindSummary {
  tasks: number
  trials: number
  passRate: number
  factRecall: number | null
}

export interface VarianceSummary {
  trialsPerTask: number
  trialPassRates: number[]
  trialPassRateStdDev: number
  allTrialsPassRate: number // pass^k: fraction of tasks passing every trial
  anyTrialPassRate: number // pass@k: fraction of tasks passing at least one trial
  disagreeingTasks: string[] // task IDs that passed some trials and failed others
}

export interface ModeSummary {
  mode: EvalMode
  tasks: number
  trials: number
  errors: number
  passRate: number
  factRecall: number
  citationRate: number
  expectedCitationRate: number
  byKind: Record<TaskKind, KindSummary>
  variance: VarianceSummary
  avgInputTokens: number
  avgOutputTokens: number
  avgTotalTokens: number
  avgCostUsd: number
  totalCostUsd: number
  avgDurationMs: number
  avgToolCalls: number
}

export interface ParsedClaudeStream {
  answer: string
  model: string
  toolCalls: ToolCall[]
  usage: TokenUsage
  costUsd: number
  durationMs: number
  numTurns: number
  isError: boolean
  error?: string
}

/** Parses newline-delimited JSON from `claude -p --output-format stream-json --verbose`. */
export function parseStreamJson(ndjson: string, fallbackModel = ''): ParsedClaudeStream {
  const toolCalls: ToolCall[] = []
  let model = fallbackModel
  let answer = ''
  let costUsd = 0
  let durationMs = 0
  let numTurns = 0
  let isError = false
  let error: string | undefined
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }

  for (const rawLine of ndjson.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('{')) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }

    if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') {
      model = event.model
    }

    if (event.type === 'assistant' && event.message && typeof event.message === 'object') {
      const msg = event.message as { content?: unknown[]; model?: string }
      if (typeof msg.model === 'string') model = msg.model
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === 'object' && (block as { type?: string }).type === 'tool_use') {
            const b = block as { name?: string; input?: Record<string, unknown> }
            toolCalls.push({ name: b.name ?? 'unknown', input: b.input ?? {} })
          }
        }
      }
    }

    if (event.type === 'result') {
      if (typeof event.result === 'string') answer = event.result
      if (typeof event.total_cost_usd === 'number') costUsd = event.total_cost_usd
      if (typeof event.duration_ms === 'number') durationMs = event.duration_ms
      if (typeof event.num_turns === 'number') numTurns = event.num_turns
      if (event.is_error === true) {
        isError = true
        error = typeof event.result === 'string' ? event.result : String(event.subtype ?? 'error')
      }

      // Prefer modelUsage totals (aggregated across all turns), falling back to usage.
      const modelUsage = event.modelUsage as Record<string, Record<string, unknown>> | undefined
      if (modelUsage && typeof modelUsage === 'object' && Object.keys(modelUsage).length > 0) {
        usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
        for (const [m, stats] of Object.entries(modelUsage)) {
          if (!model) model = m
          usage.inputTokens += Number(stats.inputTokens ?? 0)
          usage.outputTokens += Number(stats.outputTokens ?? 0)
          usage.cacheReadTokens += Number(stats.cacheReadInputTokens ?? 0)
          usage.cacheCreationTokens += Number(stats.cacheCreationInputTokens ?? 0)
        }
      } else if (event.usage && typeof event.usage === 'object') {
        const u = event.usage as Record<string, unknown>
        usage = {
          inputTokens: Number(u.input_tokens ?? 0),
          outputTokens: Number(u.output_tokens ?? 0),
          cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
          cacheCreationTokens: Number(u.cache_creation_input_tokens ?? 0),
        }
      }
    }
  }

  return { answer, model, toolCalls, usage, costUsd, durationMs, numTurns, isError, error }
}

/** Extracts unique Supabase Edge Functions doc slugs cited in an answer. */
export function extractCitedPages(text: string): string[] {
  const matches = text.matchAll(/https?:\/\/supabase\.com\/docs\/guides\/functions\/([a-z0-9/_-]+)/gi)
  const pages = new Set<string>()
  for (const m of matches) {
    pages.add(m[1].replace(/[.,;:!?)\]]+$/, '').replace(/\/+$/, ''))
  }
  return Array.from(pages)
}

/** Returns all valid page slugs referenced by a task's facts (primary + also_on). */
export function expectedPagesForTask(task: Task): Set<string> {
  const pages = new Set<string>()
  for (const f of task.facts) {
    pages.add(f.page)
    for (const alt of Object.keys(f.also_on ?? {})) pages.add(alt)
  }
  return pages
}

export function totalTokens(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length
}

function stdDev(xs: number[]): number {
  if (xs.length <= 1) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length)
}

export function summarizeMode(
  mode: EvalMode,
  tasks: Task[],
  runs: TrialRun[],
  grades: TrialGrade[],
): ModeSummary {
  const modeRuns = runs.filter((r) => r.mode === mode)
  const modeGrades = grades.filter((g) => g.mode === mode)
  const taskMap = new Map(tasks.map((t) => [t.id, t]))
  const taskIds = Array.from(new Set(modeGrades.map((g) => g.taskId)))

  const passedCount = modeGrades.filter((g) => g.passed).length
  const answerableGrades = modeGrades.filter((g) => g.kind !== 'not_covered')
  const totalFacts = answerableGrades.reduce((s, g) => s + g.factsTotal, 0)
  const passedFacts = answerableGrades.reduce((s, g) => s + g.factsPassed, 0)

  const citedAny = answerableGrades.filter((g) => g.citedPages.length > 0).length
  const citedExpected = answerableGrades.filter((g) => g.citedExpectedPage).length

  const kinds: TaskKind[] = ['lookup', 'troubleshoot', 'multi_page', 'not_covered']
  const byKind = {} as Record<TaskKind, KindSummary>
  for (const kind of kinds) {
    const kg = modeGrades.filter((g) => g.kind === kind)
    const kTasks = new Set(kg.map((g) => g.taskId)).size
    const kFacts = kg.reduce((s, g) => s + g.factsTotal, 0)
    const kFactsPassed = kg.reduce((s, g) => s + g.factsPassed, 0)
    byKind[kind] = {
      tasks: kTasks,
      trials: kg.length,
      passRate: kg.length === 0 ? 0 : kg.filter((g) => g.passed).length / kg.length,
      factRecall: kind === 'not_covered' || kFacts === 0 ? null : kFactsPassed / kFacts,
    }
  }

  // Run-to-run variance across trial indices and per-task consistency (pass^k / pass@k).
  const trialNums = Array.from(new Set(modeGrades.map((g) => g.trial))).sort((a, b) => a - b)
  const trialPassRates = trialNums.map((tr) => {
    const tg = modeGrades.filter((g) => g.trial === tr)
    return tg.length === 0 ? 0 : tg.filter((g) => g.passed).length / tg.length
  })

  let allPass = 0
  let anyPass = 0
  const disagreeingTasks: string[] = []
  for (const id of taskIds) {
    const tg = modeGrades.filter((g) => g.taskId === id)
    const p = tg.filter((g) => g.passed).length
    if (p === tg.length) allPass++
    if (p > 0) anyPass++
    if (p > 0 && p < tg.length) disagreeingTasks.push(id)
  }

  const variance: VarianceSummary = {
    trialsPerTask: trialNums.length,
    trialPassRates,
    trialPassRateStdDev: stdDev(trialPassRates),
    allTrialsPassRate: taskIds.length === 0 ? 0 : allPass / taskIds.length,
    anyTrialPassRate: taskIds.length === 0 ? 0 : anyPass / taskIds.length,
    disagreeingTasks: disagreeingTasks.sort(),
  }

  const totalCost = modeRuns.reduce((s, r) => s + r.costUsd, 0)
  // Keep taskMap referenced cleanly if needed for future checks
  void taskMap

  return {
    mode,
    tasks: taskIds.length,
    trials: modeGrades.length,
    errors: modeRuns.filter((r) => r.isError).length,
    passRate: modeGrades.length === 0 ? 0 : passedCount / modeGrades.length,
    factRecall: totalFacts === 0 ? 0 : passedFacts / totalFacts,
    citationRate: answerableGrades.length === 0 ? 0 : citedAny / answerableGrades.length,
    expectedCitationRate: answerableGrades.length === 0 ? 0 : citedExpected / answerableGrades.length,
    byKind,
    variance,
    avgInputTokens: mean(modeRuns.map((r) => r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheCreationTokens)),
    avgOutputTokens: mean(modeRuns.map((r) => r.usage.outputTokens)),
    avgTotalTokens: mean(modeRuns.map((r) => totalTokens(r.usage))),
    avgCostUsd: mean(modeRuns.map((r) => r.costUsd)),
    totalCostUsd: totalCost,
    avgDurationMs: mean(modeRuns.map((r) => r.durationMs)),
    avgToolCalls: mean(modeRuns.map((r) => r.toolCalls.length)),
  }
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`
const usd = (n: number) => `$${n.toFixed(4)}`
const int = (n: number) => Math.round(n).toLocaleString('en-US')

export function formatSummaryMarkdown(
  summaries: Partial<Record<EvalMode, ModeSummary>>,
): string {
  const without = summaries.without
  const withTool = summaries.with
  const cols: string[] = ['Metric']
  if (without) cols.push('Without tool')
  if (withTool) cols.push('With `search_docs`')
  if (without && withTool) cols.push('Delta')

  const row = (label: string, a?: string, b?: string, delta?: string) => {
    const cells = [label]
    if (without) cells.push(a ?? '—')
    if (withTool) cells.push(b ?? '—')
    if (without && withTool) cells.push(delta ?? '—')
    return `| ${cells.join(' | ')} |`
  }

  const deltaPct = (a?: number, b?: number) => {
    if (a === undefined || b === undefined) return '—'
    const pp = (b - a) * 100
    return `${pp >= 0 ? '+' : ''}${pp.toFixed(1)} pp`
  }

  const kindRow = (label: string, kind: TaskKind) => {
    const a = without && without.byKind[kind].trials > 0 ? without.byKind[kind].passRate : undefined
    const b = withTool && withTool.byKind[kind].trials > 0 ? withTool.byKind[kind].passRate : undefined
    return row(label, a !== undefined ? pct(a) : undefined, b !== undefined ? pct(b) : undefined, deltaPct(a, b))
  }

  const lines = [
    `| ${cols.join(' | ')} |`,
    `| ${cols.map(() => '---').join(' | ')} |`,
    row('Overall pass rate', without && pct(without.passRate), withTool && pct(withTool.passRate), deltaPct(without?.passRate, withTool?.passRate)),
    row('Fact recall (answerable)', without && pct(without.factRecall), withTool && pct(withTool.factRecall), deltaPct(without?.factRecall, withTool?.factRecall)),
    kindRow('Lookup pass rate', 'lookup'),
    kindRow('Troubleshoot pass rate', 'troubleshoot'),
    kindRow('Multi-page pass rate', 'multi_page'),
    kindRow('Not-covered abstention', 'not_covered'),
    row('Cited expected docs URL', without && pct(without.expectedCitationRate), withTool && pct(withTool.expectedCitationRate), deltaPct(without?.expectedCitationRate, withTool?.expectedCitationRate)),
    row(
      'Run-to-run std dev (trials)',
      without && pct(without.variance.trialPassRateStdDev),
      withTool && pct(withTool.variance.trialPassRateStdDev),
      deltaPct(without?.variance.trialPassRateStdDev, withTool?.variance.trialPassRateStdDev),
    ),
    row(
      'All-trials pass (pass^k)',
      without && pct(without.variance.allTrialsPassRate),
      withTool && pct(withTool.variance.allTrialsPassRate),
      deltaPct(without?.variance.allTrialsPassRate, withTool?.variance.allTrialsPassRate),
    ),
    row(
      'Any-trial pass (pass@k)',
      without && pct(without.variance.anyTrialPassRate),
      withTool && pct(withTool.variance.anyTrialPassRate),
      deltaPct(without?.variance.anyTrialPassRate, withTool?.variance.anyTrialPassRate),
    ),
    row(
      'Avg tokens / task',
      without && int(without.avgTotalTokens),
      withTool && int(withTool.avgTotalTokens),
      without && withTool ? `${withTool.avgTotalTokens >= without.avgTotalTokens ? '+' : ''}${int(withTool.avgTotalTokens - without.avgTotalTokens)}` : '—',
    ),
    row(
      'Avg cost / task',
      without && usd(without.avgCostUsd),
      withTool && usd(withTool.avgCostUsd),
      without && withTool ? `${withTool.avgCostUsd >= without.avgCostUsd ? '+' : ''}${usd(withTool.avgCostUsd - without.avgCostUsd)}` : '—',
    ),
    row(
      'Total cost',
      without && usd(without.totalCostUsd),
      withTool && usd(withTool.totalCostUsd),
      without && withTool ? `${withTool.totalCostUsd >= without.totalCostUsd ? '+' : ''}${usd(withTool.totalCostUsd - without.totalCostUsd)}` : '—',
    ),
    row(
      'Avg latency / task',
      without && `${(without.avgDurationMs / 1000).toFixed(1)}s`,
      withTool && `${(withTool.avgDurationMs / 1000).toFixed(1)}s`,
      without && withTool ? `${withTool.avgDurationMs >= without.avgDurationMs ? '+' : ''}${((withTool.avgDurationMs - without.avgDurationMs) / 1000).toFixed(1)}s` : '—',
    ),
    row(
      'Avg search_docs calls',
      without && without.avgToolCalls.toFixed(2),
      withTool && withTool.avgToolCalls.toFixed(2),
      '—',
    ),
  ]

  return lines.join('\n')
}

export interface GateResult {
  passed: boolean
  passRate: number
  problems: string[]
  flaky: string[]
}

export const GATE_MIN_TRIALS = 3
export const GATE_MIN_PASS_RATE = 0.9

/**
 * Merge gate for the with-tool trials. A single miss is normal model noise, so a task only counts as
 * broken when it fails every trial, which is how the real gaps in the week 2 run looked. The pass-rate
 * floor catches many tasks getting a little worse at once.
 */
export function evaluateGate(grades: TrialGrade[], taskIds: string[]): GateResult {
  const withTool = grades.filter((g) => g.mode === 'with')
  const problems: string[] = []
  const flaky: string[] = []

  for (const id of taskIds) {
    const trials = withTool.filter((g) => g.taskId === id)
    const passes = trials.filter((g) => g.passed).length
    // A partial run must never pass the gate just because the missing tasks could not fail.
    if (trials.length < GATE_MIN_TRIALS) {
      problems.push(`${id}: only ${trials.length} of ${GATE_MIN_TRIALS} trials were graded`)
    } else if (passes === 0) {
      problems.push(`${id}: failed all ${trials.length} trials. Last reason: ${trials[trials.length - 1].reason.slice(0, 200)}`)
    } else if (passes < trials.length) {
      flaky.push(id)
    }
  }

  const passRate = withTool.length === 0 ? 0 : withTool.filter((g) => g.passed).length / withTool.length
  if (passRate < GATE_MIN_PASS_RATE) {
    problems.push(`Pass rate ${(passRate * 100).toFixed(1)}% is below ${GATE_MIN_PASS_RATE * 100}%`)
  }
  return { passed: problems.length === 0, passRate, problems, flaky }
}

/**
 * Returns a save function for a file that several workers update. Saves run one at a time, and each
 * takes its snapshot when it starts writing, so an older one can never land on top of a newer one.
 */
export function serialSaver(snapshot: () => string, write: (text: string) => Promise<void>): () => Promise<void> {
  let last: Promise<void> = Promise.resolve()
  return () => (last = last.then(() => write(snapshot())))
}

/** The most recently created run. File names do not sort by age: benchmark.json comes after every date. */
export function newestRun(runs: { path: string; createdAt: string }[]): string | undefined {
  return runs.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1)?.path
}
