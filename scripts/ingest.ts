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
const BATCH = 8

const root = Deno.args[0] ?? 'docs-src'
const db = createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } })

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function embed(inputs: string[]): Promise<number[][]> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ingest-token': INGEST_TOKEN },
    body: JSON.stringify({ inputs }),
  })
  if (!res.ok) throw new Error(`embed failed: ${res.status} ${await res.text()}`)
  return (await res.json()).embeddings
}

let pages = 0, written = 0, skipped = 0
for await (const entry of walk(root, { exts: ['.mdx', '.md'] })) {
  const path = relative(root, entry.path).replaceAll('\\', '/')
  const sourcePath = `guides/functions/${path}`
  const url = DOCS_URL + path.replace(/\.mdx?$/, '')
  const chunks = chunkMdx(await Deno.readTextFile(entry.path), path)
  pages++

  const { data: existing } = await db.from('doc_chunks').select('chunk_index, checksum').eq('source_path', sourcePath)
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
  await db.from('doc_chunks').delete().eq('source_path', sourcePath).gte('chunk_index', chunks.length)
  console.log(`${sourcePath}: ${chunks.length} chunks`)
}
console.log(`Done: ${pages} pages, ${written} chunks embedded, ${skipped} unchanged.`)
