// Offline unit tests for the chunker: deno test tests/chunk.test.ts
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { chunkMdx, cleanMdx, embeddingText, parseTitle } from '../scripts/chunk.ts'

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
