// Turns text into gte-small embeddings for the ingest script.
// Protected by a shared token because verify_jwt is off for this function.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts'

const session = new Supabase.ai.Session('gte-small')

Deno.serve(async (req) => {
  if (req.headers.get('x-ingest-token') !== Deno.env.get('INGEST_TOKEN')) {
    return new Response('Unauthorized', { status: 401 })
  }
  const { inputs } = (await req.json()) as { inputs: string[] }
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 16) {
    return new Response('Send 1 to 16 strings as "inputs"', { status: 400 })
  }
  const embeddings: number[][] = []
  for (const input of inputs) {
    embeddings.push((await session.run(input, { mean_pool: true, normalize: true })) as number[])
  }
  return Response.json({ embeddings })
})
