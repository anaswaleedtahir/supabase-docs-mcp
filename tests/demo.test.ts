// Checks that `deno task demo` gives a new user working sample data. Uses its own user and deletes it.
// Needs the local stack, like records.test.ts. Run: deno task test:records
import { assert, assertEquals, assertRejects, assertStringIncludes } from 'jsr:@std/assert@1'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { SAMPLE_DEPLOYS, setUpDemo } from '../scripts/demo.ts'

const url = Deno.env.get('SUPABASE_URL')!
const secretKey = Deno.env.get('SUPABASE_SECRET_KEY')!
const publishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY')!

async function failedDeploys(token: string): Promise<string> {
  const res = await fetch(`${url}/functions/v1/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'query_records', arguments: { status: 'failed' } } }),
  })
  const raw = await res.text()
  const line = raw.split('\n').find((l) => l.startsWith('data:'))
  return JSON.parse(line ? line.slice(5) : raw).result.content[0].text
}

Deno.test('the demo refuses a hosted project', async () => {
  await assertRejects(() => setUpDemo('https://example.supabase.co', 'x', 'x'), Error, 'Refusing to run')
})

Deno.test('the demo token reads the sample deploys, and a second run replaces them', async () => {
  const email = `demo-${crypto.randomUUID().slice(0, 8)}@example.test`
  let userId: string | undefined
  try {
    const first = await setUpDemo(url, secretKey, publishableKey, email)
    userId = first.userId
    const second = await setUpDemo(url, secretKey, publishableKey, email)
    assertEquals(second.userId, first.userId)
    const failed = SAMPLE_DEPLOYS.filter((d) => d.status === 'failed').length
    const text = await failedDeploys(second.token)
    assertStringIncludes(text, `Showing ${failed} of ${failed} deployments`)
    // The newest failure is the one the suggested question is about.
    assertEquals(JSON.parse(text.slice(text.indexOf('\n')))[0].error_code, 'BOOT_ERROR')
  } finally {
    if (userId) {
      const admin = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } })
      const { error } = await admin.auth.admin.deleteUser(userId)
      assert(!error, `could not delete the demo test user: ${error?.message}`)
    }
  }
})
