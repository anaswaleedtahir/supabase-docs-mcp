// Runs the 24 eval tasks through `claude -p` without vs. with the `search_docs` MCP tool,
// recording answers, tool calls, tokens, cost, and latency across multiple trials.
//
// Usage:
//   deno task eval:run -- --trials=3 --model=sonnet
//   deno task eval:run -- --modes=without,with --tasks=smtp-ports,cron-401 --trials=1
import { parseArgs } from 'jsr:@std/cli@1/parse-args'
import { ensureDir } from 'jsr:@std/fs@1/ensure-dir'
import { type EvalMode, type EvalRunFile, parseStreamJson, serialSaver, type Task, type TrialRun } from './types.ts'

const SYSTEM_WITHOUT =
  'You are a concise, accurate assistant answering questions about Supabase Edge Functions. ' +
  'Answer directly based on what you know. If a feature or guarantee is not supported or not covered by Supabase Edge Functions documentation, say so clearly instead of guessing.'

const SYSTEM_WITH =
  'You are a concise, accurate assistant answering questions about Supabase Edge Functions. ' +
  'Use the search_docs tool to check the Supabase Edge Functions documentation before answering, and cite the returned docs URL(s). ' +
  'If search_docs returns nothing relevant or the docs do not cover the question, state clearly that the docs do not cover it instead of guessing.'

const rawArgs = Deno.args[0] === '--' ? Deno.args.slice(1) : Deno.args
const args = parseArgs(rawArgs, {
  string: ['model', 'effort', 'modes', 'tasks', 'mcp-url', 'out', 'concurrency', 'trials'],
  default: {
    model: 'sonnet',
    effort: 'low',
    modes: 'without,with',
    trials: '3',
    concurrency: '2',
    'mcp-url': Deno.env.get('MCP_URL') ?? 'http://127.0.0.1:54321/functions/v1/mcp',
  },
})

const model = args.model
const effort = args.effort
const trials = Math.max(1, Number(args.trials) || 3)
const concurrency = Math.max(1, Number(args.concurrency) || 2)
const mcpUrl = args['mcp-url']
const modes = args.modes
  .split(',')
  .map((m) => m.trim())
  .filter((m): m is EvalMode => m === 'without' || m === 'with')

if (modes.length === 0) {
  console.error('Specify --modes=without,with (or one of them).')
  Deno.exit(1)
}

const allTasks: Task[] = JSON.parse(await Deno.readTextFile('evals/tasks.json'))
const selectedTasks = args.tasks
  ? allTasks.filter((t) => new Set(args.tasks!.split(',').map((s) => s.trim())).has(t.id))
  : allTasks

if (selectedTasks.length === 0) {
  console.error(`No tasks matched --tasks=${args.tasks}`)
  Deno.exit(1)
}

async function checkMcpServer(url: string): Promise<void> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const body = await res.text()
    if (!res.ok || !body.includes('"search_docs"')) {
      throw new Error(`Unexpected response (${res.status}): ${body.slice(0, 200)}`)
    }
  } catch (err) {
    throw new Error(
      `MCP server is not reachable at ${url} (${err instanceof Error ? err.message : String(err)}). ` +
        `Start the local stack with \`npx supabase start\` before running with-tool evals.`,
    )
  }
}

async function runOne(task: Task, mode: EvalMode, trial: number): Promise<TrialRun> {
  const mcpConfig =
    mode === 'with'
      ? JSON.stringify({ mcpServers: { 'supabase-docs': { type: 'http', url: mcpUrl } } })
      : JSON.stringify({ mcpServers: {} })

  const cliArgs = [
    '-p',
    '--model', model,
    '--effort', effort,
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', mcpConfig,
    '--setting-sources', '',
    '--no-session-persistence',
    '--output-format', 'stream-json',
    '--verbose',
    '--system-prompt', mode === 'with' ? SYSTEM_WITH : SYSTEM_WITHOUT,
  ]

  if (mode === 'with') {
    cliArgs.push('--allowedTools', 'mcp__supabase-docs__search_docs')
  }

  cliArgs.push('--', task.question)

  const started = performance.now()
  const cmd = new Deno.Command('claude', {
    args: cliArgs,
    stdout: 'piped',
    stderr: 'piped',
  })
  const { code, stdout, stderr } = await cmd.output()
  const elapsedMs = Math.round(performance.now() - started)

  const outText = new TextDecoder().decode(stdout)
  const errText = new TextDecoder().decode(stderr).trim()
  const parsed = parseStreamJson(outText, model)

  const isError = code !== 0 || parsed.isError || (!parsed.answer && Boolean(errText))
  return {
    taskId: task.id,
    kind: task.kind,
    mode,
    trial,
    model: parsed.model || model,
    answer: parsed.answer,
    toolCalls: parsed.toolCalls,
    usage: parsed.usage,
    costUsd: parsed.costUsd,
    durationMs: parsed.durationMs || elapsedMs,
    numTurns: parsed.numTurns,
    isError,
    ...(isError ? { error: parsed.error ?? (errText || `claude exited with code ${code}`) } : {}),
  }
}

if (modes.includes('with')) {
  await checkMcpServer(mcpUrl)
}

await ensureDir('evals/results')
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const outPath = args.out ?? `evals/results/${stamp}-${model}.json`

const runFile: EvalRunFile = {
  createdAt: new Date().toISOString(),
  model,
  effort,
  trials,
  modes,
  mcpUrl,
  taskIds: selectedTasks.map((t) => t.id),
  runs: [],
}

interface Job {
  task: Task
  mode: EvalMode
  trial: number
}

const jobs: Job[] = []
for (let trial = 1; trial <= trials; trial++) {
  for (const mode of modes) {
    for (const task of selectedTasks) {
      jobs.push({ task, mode, trial })
    }
  }
}

console.log(
  `Running ${jobs.length} eval trials (${selectedTasks.length} tasks × ${modes.join('/')} × ${trials} trial(s), model=${model}, effort=${effort}, concurrency=${concurrency})`,
)
console.log(`Saving to ${outPath}\n`)

// Write a temporary file and rename it, so stopping mid-write cannot corrupt the results so far.
const save = serialSaver(
  () => JSON.stringify(runFile, null, 2) + '\n',
  async (text) => {
    await Deno.writeTextFile(`${outPath}.tmp`, text)
    await Deno.rename(`${outPath}.tmp`, outPath)
  },
)

let nextIdx = 0
let done = 0

async function worker() {
  while (true) {
    const idx = nextIdx++
    if (idx >= jobs.length) return
    const { task, mode, trial } = jobs[idx]
    const result = await runOne(task, mode, trial)
    runFile.runs.push(result)
    done++
    const status = result.isError ? 'ERR ' : 'ok  '
    const calls = mode === 'with' ? ` calls=${result.toolCalls.length}` : ''
    console.log(
      `[${String(done).padStart(String(jobs.length).length)}/${jobs.length}] ${status} t${trial} ${mode.padEnd(7)} ${task.id.padEnd(22)} $${result.costUsd.toFixed(4)} ${(result.durationMs / 1000).toFixed(1)}s${calls}`,
    )
    if (result.isError && result.error) {
      console.error(`    error: ${result.error.slice(0, 200)}`)
    }
    await save()
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

const totalCost = runFile.runs.reduce((s, r) => s + r.costUsd, 0)
console.log(`\nDone. ${runFile.runs.length} runs saved to ${outPath} (total cost $${totalCost.toFixed(4)}).`)
console.log(`Next: deno task eval:grade ${outPath}`)
