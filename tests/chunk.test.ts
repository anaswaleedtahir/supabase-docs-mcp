// Offline unit tests for the chunker: deno test tests/chunk.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { chunkMdx, cleanMdx, embeddingText, parseDescription, parseTitle } from '../scripts/chunk.ts'

const page = `---
id: 'functions-secrets'
title: 'Environment variables'
---

import Foo from './foo'

Intro paragraph.

<Admonition type="note">
Keep secrets out of Git.
</Admonition>

## Local secrets

Use \`supabase/functions/.env\`.

\`\`\`tsx
const el = <Button>Save</Button>
\`\`\`

### Production secrets

Run \`supabase secrets set\`.
`

Deno.test('reads the title from frontmatter', () => {
  assertEquals(parseTitle(page), 'Environment variables')
})

Deno.test('strips imports and JSX tags but keeps their text', () => {
  const text = cleanMdx(page)
  assert(!text.includes('import Foo'))
  assert(!text.includes('<Admonition'))
  assert(text.includes('Keep secrets out of Git.'))
})

Deno.test('leaves JSX inside code blocks alone', () => {
  assert(cleanMdx(page).includes('<Button>Save</Button>'))
})

Deno.test('splits on headings and records the heading', () => {
  const chunks = chunkMdx(page, 'fallback')
  assertEquals(chunks.map((c) => c.heading), [null, 'Local secrets', 'Production secrets'])
  assertEquals(chunks.map((c) => c.index), [0, 1, 2])
  assert(chunks.every((c) => c.title === 'Environment variables'))
})

Deno.test('keeps every chunk under the size limit', () => {
  const long = `---\ntitle: 'Long'\n---\n\n` + Array.from({ length: 40 }, (_, i) => `Paragraph ${i} `.repeat(20)).join('\n\n')
  const chunks = chunkMdx(long, 'Long')
  assert(chunks.length > 1)
  assert(chunks.every((c) => c.content.length <= 1500))
})

Deno.test('embedding text carries title and heading', () => {
  const [, second] = chunkMdx(page, 'x')
  assert(embeddingText(second).startsWith('Environment variables - Local secrets'))
})

Deno.test('reads description from frontmatter and puts it at the end of the embedding text', () => {
  const withDesc = `---\ntitle: 'Environment variables'\ndescription: 'Set, read, and deploy Edge Function secrets.'\n---\n\n## Production secrets\n\nRun \`supabase secrets set\`.`
  assertEquals(parseDescription(withDesc), 'Set, read, and deploy Edge Function secrets.')
  assertEquals(parseDescription(page), null)
  const [chunk] = chunkMdx(withDesc, 'x')
  // Last, so it adds page context without outweighing the passage.
  assertEquals(
    embeddingText(chunk),
    'Environment variables - Production secrets\n\nRun `supabase secrets set`.\n\nSet, read, and deploy Edge Function secrets.'
  )
})

Deno.test('strips $-prefixed components such as <$CodeSample />', () => {
  const text = cleanMdx('Before.\n\n<$CodeSample\npath="/a/b.ts"\nlanguage="typescript"\n/>\n\nAfter.')
  assertEquals(text, 'Before.\n\nAfter.')
})

Deno.test('applies the size limit to text directly under a heading', () => {
  const chunks = chunkMdx(`## Heading\n${'word '.repeat(800)}`, 'x')
  assert(chunks.length > 1)
  assert(chunks.every((c) => c.content.length <= 1500 && c.heading === 'Heading'))
  assertEquals(chunks.flatMap((c) => c.content.split(/\s+/)).length, 800)
})

Deno.test('splits long code blocks on line breaks and fences every piece', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `const value${i} = compute(${i})`)
  const chunks = chunkMdx('```ts\n' + lines.join('\n') + '\n```', 'x')
  assert(chunks.length > 1)
  for (const c of chunks) {
    assert(c.content.length <= 1500)
    assert(c.content.startsWith('```ts\n') && c.content.endsWith('\n```'))
  }
  const rejoined = chunks.flatMap((c) => c.content.split('\n').slice(1, -1))
  assertEquals(rejoined, lines)
})
