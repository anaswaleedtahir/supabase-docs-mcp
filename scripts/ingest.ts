// Chunks the docs set, embeds each chunk through the embed function and upserts it into doc_chunks.
// Usage: deno run --allow-read --allow-net --allow-env --env-file=.env scripts/ingest.ts docs-src
import { createClient } from 'npm:@supabase/supabase-js@2'
import { walk } from 'jsr:@std/fs@1/walk'
import { relative } from 'jsr:@std/path@1'
import { chunkMdx, embeddingText } from './chunk.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')! // http://127.0.0.1:54321 locally
const SECRET_KEY = Deno.env.get('SUPABASE_SECRET_KEY')! // from `npx supabase status`; never commit it
const INGEST_TOKEN = Deno.env.get('INGEST_TOKEN')! // same value as in supabase/functions/.env
const DOCS_URL = 'https://supabase.com/docs/guides/functions/'
// A long chunk costs up to ~0.5s of CPU to embed and an edge function worker gets about 2s,
// so bigger batches get the worker killed.
const BATCH = 2
const ATTEMPTS = 4

const root = Deno.args[0] ?? 'docs-src'
const db = createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } })

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function embed(inputs: string[]): Promise<number[][]> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ingest-token': INGEST_TOKEN },
      body: JSON.stringify({ inputs }),
    })
    if (res.ok) return (await res.json()).embeddings
    const message = `embed failed: ${res.status} ${await res.text()}`
    // A worker that has used up its CPU budget is replaced, so a 5xx is worth retrying; a 4xx is not.
    if (res.status < 500 || attempt === ATTEMPTS) throw new Error(message)
    console.warn(`${message} (attempt ${attempt} of ${ATTEMPTS}, retrying)`)
    await new Promise((r) => setTimeout(r, 500 * attempt))
  }
}

const seen = new Set<string>()
let pages = 0, written = 0, skipped = 0
for await (const entry of walk(root, { exts: ['.mdx', '.md'] })) {
  const path = relative(root, entry.path).replaceAll('\\', '/')
  const sourcePath = `guides/functions/${path}`
  const url = DOCS_URL + path.replace(/\.mdx?$/, '')
  const chunks = chunkMdx(await Deno.readTextFile(entry.path), path)
  pages++
  seen.add(sourcePath)

  const { data: existing, error: lookupError } = await db.from('doc_chunks').select('chunk_index, checksum').eq('source_path', sourcePath)
  if (lookupError) throw new Error(`${sourcePath}: checksum lookup failed: ${lookupError.message}`)
  const known = new Map((existing ?? []).map((r) => [r.chunk_index, r.checksum]))

  const rows = []
  for (const c of chunks) {
    const checksum = await sha256(embeddingText(c))
    if (known.get(c.index) === checksum) { skipped++; continue }
    rows.push({ source_path: sourcePath, title: c.title, heading: c.heading, url, chunk_index: c.index, content: c.content, checksum, text: embeddingText(c) })
  }

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH)
    const embeddings = await embed(batch.map((r) => r.text))
    const { error } = await db.from('doc_chunks').upsert(
      batch.map(({ text: _text, ...r }, j) => ({ ...r, embedding: embeddings[j] })),
      { onConflict: 'source_path,chunk_index' }
    )
    if (error) throw new Error(`${sourcePath}: ${error.message}`)
    written += batch.length
  }

  // A page that got shorter leaves old chunks behind; remove them.
  const { error: trimError } = await db
    .from('doc_chunks').delete().eq('source_path', sourcePath).gte('chunk_index', chunks.length)
  if (trimError) throw new Error(`${sourcePath}: removing old chunks failed: ${trimError.message}`)
  console.log(`${sourcePath}: ${chunks.length} chunks`)
}

// Without this check, an empty or wrong folder would make every stored page look deleted.
if (pages === 0) throw new Error(`No .md or .mdx files in ${root}. Run scripts/fetch-docs.sh first.`)

// Pages deleted or renamed in the docs set leave all their chunks behind; remove those too.
// Every page has a chunk 0, so this reads one row per page.
const { data: stored, error: storedError } = await db.from('doc_chunks').select('source_path').eq('chunk_index', 0)
if (storedError) throw new Error(`listing stored pages failed: ${storedError.message}`)
const stale = (stored ?? []).map((r) => r.source_path).filter((p) => !seen.has(p))
for (const path of stale) {
  const { error } = await db.from('doc_chunks').delete().eq('source_path', path)
  if (error) throw new Error(`${path}: removing deleted page failed: ${error.message}`)
  console.log(`${path}: removed, no longer in the docs set`)
}

console.log(`Done: ${pages} pages, ${written} chunks embedded, ${skipped} unchanged, ${stale.length} pages removed.`)
