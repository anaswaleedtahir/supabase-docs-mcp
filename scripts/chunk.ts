// Splits one MDX docs page into chunks small enough for gte-small (512 tokens max).
export interface Chunk {
  title: string
  description: string | null
  heading: string | null
  index: number
  content: string
}

const MAX_CHARS = 1500 // roughly 350-400 tokens of English prose

function parseFrontmatterField(mdx: string, field: string): string | null {
  const fm = mdx.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!fm) return null
  const line = fm[1].match(new RegExp(`^${field}:\\s*(.+?)\\s*$`, 'm'))
  if (!line) return null
  const value = line[1]
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1).trim() || null
  }
  return value || null
}

export function parseTitle(mdx: string): string | null {
  return parseFrontmatterField(mdx, 'title')
}

export function parseDescription(mdx: string): string | null {
  return parseFrontmatterField(mdx, 'description')
}

// Drops frontmatter, import/export lines and JSX component tags (including <$CodeSample />), but leaves code blocks alone.
export function cleanMdx(mdx: string): string {
  const body = mdx.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const parts = body.split(/(```[\s\S]*?```)/g)
  return parts
    .map((part) =>
      part.startsWith('```')
        ? part
        : part
            .replace(/^(import|export)\s.*$/gm, '')
            .replace(/<\/?\$?[A-Z][A-Za-z0-9.]*(\s[^>]*)?\/?>/g, '')
            .replace(/[ \t]{2,}/g, ' ') // padded markdown tables waste most of the budget
            .replace(/\|\s?-{3,}\s?/g, '|---')
            .replace(/\n{3,}/g, '\n\n')
    )
    .join('')
    .trim()
}

// Splits into blocks on blank lines, keeping each fenced code block whole.
function blocks(text: string): string[] {
  const out: string[] = []
  for (const part of text.split(/(```[\s\S]*?```)/g)) {
    if (part.startsWith('```')) out.push(part.trim())
    else out.push(...part.split(/\n\s*\n/).map((b) => b.trim()))
  }
  return out.filter((b) => b.length > 0)
}

// Cuts a block that is over the limit into pieces, on line breaks where possible.
// Each piece of a code block gets its own opening and closing fence, so it stays valid markdown.
function splitBlock(block: string): string[] {
  if (block.length <= MAX_CHARS) return [block]
  const code = block.match(/^(```[^\n]*\n)([\s\S]*?)\n?[ \t]*```$/)
  const [open, body, close] = code ? [code[1], code[2], '\n```'] : ['', block, '']
  const max = MAX_CHARS - open.length - close.length

  const pieces: string[] = []
  let current = ''
  for (let line of body.split('\n')) {
    if (current && current.length + 1 + line.length > max) {
      pieces.push(current)
      current = ''
    }
    // A single line over the limit is cut at a space, or mid-word if it has none.
    while (line.length > max) {
      const space = line.lastIndexOf(' ', max)
      const cut = space > 0 ? space : max
      pieces.push(line.slice(0, cut))
      line = line.slice(cut).trimStart()
    }
    current = current ? `${current}\n${line}` : line
  }
  if (current) pieces.push(current)
  return pieces.filter((p) => p.trim().length > 0).map((p) => open + p + close)
}

export function chunkMdx(mdx: string, fallbackTitle: string): Chunk[] {
  const title = parseTitle(mdx) ?? fallbackTitle
  const description = parseDescription(mdx)
  const chunks: Chunk[] = []
  let heading: string | null = null
  let buffer: string[] = []

  const flush = () => {
    const content = buffer.join('\n\n').trim()
    if (content.length > 0) chunks.push({ title, description, heading, index: chunks.length, content })
    buffer = []
  }

  const add = (block: string) => {
    for (const piece of splitBlock(block)) {
      const size = buffer.reduce((n, b) => n + b.length + 2, 0)
      if (size + piece.length > MAX_CHARS) flush()
      buffer.push(piece)
    }
  }

  for (const block of blocks(cleanMdx(mdx))) {
    const h = block.match(/^#{2,3}\s+(.+)$/m)
    if (h && block.startsWith('#')) {
      flush()
      heading = h[1].replace(/\[.*?\]\(.*?\)/g, '').trim()
      const rest = block.split('\n').slice(1).join('\n').trim()
      if (rest) add(rest)
      continue
    }
    add(block)
  }
  flush()
  return chunks
}

// The text that gets embedded: page title, heading and description give a short chunk its context.
// The description goes last. In front, it outweighs the passage and hides facts that sit in one section.
export function embeddingText(c: Chunk): string {
  const text = `${c.title}${c.heading ? ` - ${c.heading}` : ''}\n\n${c.content}`
  return c.description ? `${text}\n\n${c.description}` : text
}
