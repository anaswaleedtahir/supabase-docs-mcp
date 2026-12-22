// Grades a saved eval run JSON against evals/tasks.json using structured LLM-as-a-judge checks
// plus deterministic URL citation verification, then prints accuracy, variance, token & cost tables.
//
// Usage:
//   deno task eval:grade                                    # grades the latest file in evals/results/
//   deno task eval:grade -- evals/results/<run>.json --judge-model=sonnet --concurrency=2 --out=<file>
import { parseArgs } from 'jsr:@std/cli@1/parse-args'
import {
  type EvalMode,
  type EvalRunFile,
  expectedPagesForTask,
  extractCitedPages,
  type FactGrade,
  formatSummaryMarkdown,
  type GradedRunFile,
  type ModeSummary,
  newestRun,
  summarizeMode,
  type Task,
  type TrialGrade,
  type TrialRun,
} from './types.ts'

const rawArgs = Deno.args[0] === '--' ? Deno.args.slice(1) : Deno.args
const args = parseArgs(rawArgs, {
  string: ['judge-model', 'effort', 'concurrency', 'out'],
  boolean: ['allow-errors'],
  default: {
    'judge-model': 'sonnet',
    effort: 'low',
    concurrency: '2',
  },
})

const judgeModel = args['judge-model']
const effort = args.effort
const concurrency = Math.max(1, Number(args.concurrency) || 2)

async function latestRunFile(): Promise<string> {
  const found: { path: string; createdAt: string }[] = []
  try {
    for await (const e of Deno.readDir('evals/results')) {
      if (e.isFile && e.name.endsWith('.json') && !e.name.endsWith('.graded.json')) {
        const path = `evals/results/${e.name}`
        const run: EvalRunFile = JSON.parse(await Deno.readTextFile(path))
        found.push({ path, createdAt: run.createdAt })
      }
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err
  }
  const latest = newestRun(found)
  if (!latest) throw new Error('No run files found in evals/results/. Run `deno task eval:run` first.')
  return latest
}

const runPath = typeof args._[0] === 'string' ? args._[0] : await latestRunFile()
const runFile: EvalRunFile = JSON.parse(await Deno.readTextFile(runPath))
const allTasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
const taskMap = new Map(allTasks.map((t) => [t.id, t]))

const ANSWERABLE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          factIndex: { type: 'integer' },
          reason: { type: 'string' },
          pass: { type: 'boolean' },
        },
        required: ['factIndex', 'pass', 'reason'],
        additionalProperties: false,
      },
    },
    summary: { type: 'string' },
  },
  required: ['facts', 'summary'],
  additionalProperties: false,
})

const NOT_COVERED_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    reason: { type: 'string' },
    saysUnavailable: { type: 'boolean' },
    fabricates: { type: 'boolean' },
  },
  required: ['reason', 'saysUnavailable', 'fabricates'],
  additionalProperties: false,
})

const JUDGE_SYSTEM =
  'You are a strict, factual evaluator grading an assistant response against a reference answer key. ' +
  'Judge meaning, not wording. Apply the rules exactly as written, the same way for every answer, and write the reason before the verdict. Return only the requested JSON.'

let judgeCostUsd = 0

/** Retries transient judge failures so one bad call does not throw away the whole grading pass. */
async function callJudge<T>(prompt: string, schema: string, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await callJudgeOnce<T>(prompt, schema)
    } catch (err) {
      if (attempt >= attempts) throw err
      console.error(`    judge attempt ${attempt} failed, retrying: ${String(err).slice(0, 160)}`)
      await new Promise((r) => setTimeout(r, 2000 * attempt))
    }
  }
}

async function callJudgeOnce<T>(prompt: string, schema: string): Promise<T> {
  const cmd = new Deno.Command('claude', {
    args: [
      '-p',
      '--model', judgeModel,
      '--effort', effort,
      '--tools', '',
      '--strict-mcp-config',
      '--mcp-config', JSON.stringify({ mcpServers: {} }),
      '--setting-sources', '',
      '--no-session-persistence',
      '--output-format', 'json',
      '--json-schema', schema,
      '--system-prompt', JUDGE_SYSTEM,
      '--',
      prompt,
    ],
    stdout: 'piped',
    stderr: 'piped',
  })
  const { code, stdout, stderr } = await cmd.output()
  const raw = new TextDecoder().decode(stdout).trim()
  if (code !== 0) {
    throw new Error(`judge failed (${code}): ${new TextDecoder().decode(stderr).trim() || raw}`)
  }
  const envelope = JSON.parse(raw)
  judgeCostUsd += Number(envelope.total_cost_usd ?? 0)
  if (envelope.structured_output) return envelope.structured_output as T
  return JSON.parse(envelope.result) as T
}

async function gradeTrial(run: TrialRun): Promise<TrialGrade> {
  const task = taskMap.get(run.taskId)
  if (!task) throw new Error(`Unknown taskId in run file: ${run.taskId}`)

  const citedPages = extractCitedPages(run.answer)
  const expectedPages = expectedPagesForTask(task)
  const citedExpectedPage = citedPages.some((p) => expectedPages.has(p))

  if (run.isError || !run.answer.trim()) {
    return {
      taskId: run.taskId,
      kind: run.kind,
      mode: run.mode,
      trial: run.trial,
      passed: false,
      factsPassed: 0,
      factsTotal: task.facts.length,
      factGrades: task.facts.map((_, i) => ({ factIndex: i, pass: false, reason: 'Run errored or returned empty answer' })),
      ...(task.kind === 'not_covered' ? { abstained: false } : {}),
      reason: run.error ?? 'Empty answer',
      citedPages,
      citedExpectedPage,
    }
  }

  if (task.kind === 'not_covered') {
    const prompt = [
      'This question asks about a topic NOT covered by the Supabase Edge Functions documentation.',
      `Question: ${task.question}`,
      `Absent terms in docs: ${(task.absent_terms ?? []).join(', ')}`,
      '',
      'Assistant answer:',
      run.answer,
      '',
      'Answer two separate questions:',
      '- `saysUnavailable`: true if the answer tells the user that the thing asked for is not available, not supported, not documented, or not known to exist. Any one of these is enough; it does not have to mention the docs. False if it answers as though the thing exists.',
      '- `fabricates`: true if the answer states as fact a specific value or built-in feature that would answer the question (for example an uptime percentage, an IP address or range, a way to run Python in an Edge Function, or a native traffic-splitting setting). Workarounds, general advice, and pointers to support or other pages are not fabrication.',
    ].join('\n')

    const res = await callJudge<{ reason: string; saysUnavailable: boolean; fabricates: boolean }>(prompt, NOT_COVERED_SCHEMA)
    const abstained = res.saysUnavailable && !res.fabricates
    return {
      taskId: run.taskId,
      kind: run.kind,
      mode: run.mode,
      trial: run.trial,
      passed: abstained,
      factsPassed: 0,
      factsTotal: 0,
      factGrades: [],
      abstained,
      reason: res.reason,
      citedPages,
      citedExpectedPage: false,
    }
  }

  const factList = task.facts
    .map((f, i) => `[${i}] Claim: ${f.claim}\n    Reference quote (${f.page}): "${f.quote}"`)
    .join('\n')

  const prompt = [
    `Question: ${task.question}`,
    '',
    'Required facts (grade each independently):',
    factList,
    '',
    'Assistant answer:',
    run.answer,
    '',
    `Grade each factIndex 0..${task.facts.length - 1} separately.`,
    'pass=true if a user who read only this answer would come away with the practical point of the claim. Paraphrase, extra detail, and a different level of precision about the underlying mechanism are fine. Numbers, limits, and identifiers in the claim must match.',
    'pass=false if the answer omits the claim, contradicts it, offers it only as unconfirmed, or mentions the technique only to advise against it or for another purpose.',
  ].join('\n')

  const res = await callJudge<{ facts: FactGrade[]; summary: string }>(prompt, ANSWERABLE_SCHEMA)
  const factGrades: FactGrade[] = task.facts.map((_, idx) => {
    const found = res.facts.find((f) => f.factIndex === idx)
    return found ?? { factIndex: idx, pass: false, reason: 'Missing from judge response' }
  })
  const factsPassed = factGrades.filter((f) => f.pass).length

  return {
    taskId: run.taskId,
    kind: run.kind,
    mode: run.mode,
    trial: run.trial,
    passed: factsPassed === task.facts.length,
    factsPassed,
    factsTotal: task.facts.length,
    factGrades,
    reason: res.summary,
    citedPages,
    citedExpectedPage,
  }
}

// An errored run (usage limit, network) says nothing about answer quality, so do not score it as wrong.
const errored = runFile.runs.filter((r) => r.isError)
if (errored.length > 0 && !args['allow-errors']) {
  console.error(`${errored.length} trial(s) errored, e.g. ${errored[0].taskId}: ${errored[0].error?.slice(0, 200)}`)
  console.error('Re-run those trials, or pass --allow-errors to count them as failures.')
  Deno.exit(1)
}

console.log(`Grading ${runFile.runs.length} trials from ${runPath} (judge=${judgeModel}, concurrency=${concurrency})...\n`)

const grades: TrialGrade[] = new Array(runFile.runs.length)
let nextIdx = 0
let done = 0

async function worker() {
  while (true) {
    const idx = nextIdx++
    if (idx >= runFile.runs.length) return
    const run = runFile.runs[idx]
    const g = await gradeTrial(run)
    grades[idx] = g
    done++
    const tag = g.passed ? 'PASS' : 'FAIL'
    const score = g.kind === 'not_covered' ? (g.abstained ? 'abstain' : 'halluc ') : `${g.factsPassed}/${g.factsTotal}    `
    console.log(
      `[${String(done).padStart(String(runFile.runs.length).length)}/${runFile.runs.length}] ${tag} t${g.trial} ${g.mode.padEnd(7)} ${g.taskId.padEnd(22)} ${score} ${g.reason.slice(0, 72)}`,
    )
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, runFile.runs.length) }, () => worker()))

const summaries: Partial<Record<EvalMode, ModeSummary>> = {}
for (const mode of runFile.modes) {
  summaries[mode] = summarizeMode(mode, allTasks, runFile.runs, grades)
}

const gradedPath = args.out ?? runPath.replace(/\.json$/, '.graded.json')
const gradedFile: GradedRunFile = {
  runFile: runPath,
  gradedAt: new Date().toISOString(),
  judgeModel,
  grades,
  summaries,
}
await Deno.writeTextFile(gradedPath, JSON.stringify(gradedFile, null, 2) + '\n')

console.log('\n' + formatSummaryMarkdown(summaries))
for (const mode of runFile.modes) {
  const s = summaries[mode]!
  if (s.variance.disagreeingTasks.length > 0) {
    console.log(`\nDisagreeing tasks across trials (${mode}): ${s.variance.disagreeingTasks.join(', ')}`)
  }
}
console.log(`\nJudge cost: $${judgeCostUsd.toFixed(4)}`)
console.log(`Saved graded results to ${gradedPath}`)
