// query_records tests against the local stack. They create two real users and delete them afterwards.
// Needs: npx supabase start (with the deployments migration) and the `mcp` function served.
// Run: deno task test:records
import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'

const MCP_URL = Deno.env.get('MCP_URL') ?? 'http://127.0.0.1:54321/functions/v1/mcp'
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SECRET_KEY = Deno.env.get('SUPABASE_SECRET_KEY')!
const PUBLISHABLE_KEY = Deno.env.get('SUPABASE_PUBLISHABLE_KEY')!

// The tests create and delete users, so never let them touch a hosted project.
const host = SUPABASE_URL ? new URL(SUPABASE_URL).hostname : ''
if (host !== '127.0.0.1' && host !== 'localhost') {
  throw new Error(`Refusing to run: SUPABASE_URL host must be 127.0.0.1 or localhost, got "${host}"`)
}
if (!SECRET_KEY || !PUBLISHABLE_KEY) throw new Error('SUPABASE_SECRET_KEY and SUPABASE_PUBLISHABLE_KEY are required')

const SIGN_IN_ERROR = 'This tool needs a signed-in user'
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }

type Row = {
  id: number
  function_name: string
  status: string
  error_code: string | null
  region: string
  bundle_size_kb: number
  deployed_at: string
}
type Seed = Omit<Row, 'id'>

async function rpc(method: string, params: unknown, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  if (token !== undefined) headers.Authorization = `Bearer ${token}`
  const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  assertEquals(res.status, 200)
  const raw = await res.text()
  // The response may be SSE ("data: {...}") or plain JSON.
  const json = raw.includes('data:') ? raw.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : raw
  return JSON.parse(json)
}

// Returns the text, whether it is a tool error, and any protocol-level error (e.g. invalid input).
async function callTool(name: string, args: Record<string, unknown>, token?: string) {
  const out = await rpc('tools/call', { name, arguments: args }, token)
  return {
    rpcError: out.error as { message: string } | undefined,
    isError: out.result?.isError === true,
    text: (out.result?.content?.[0]?.text ?? '') as string,
  }
}

async function records(args: Record<string, unknown>, token: string) {
  const out = await callTool('query_records', args, token)
  assert(!out.rpcError && !out.isError, `unexpected error: ${out.text || JSON.stringify(out.rpcError)}`)
  if (out.text === 'No deployments matched.') return { header: out.text, rows: [] as Row[] }
  const nl = out.text.indexOf('\n')
  return { header: out.text.slice(0, nl), rows: JSON.parse(out.text.slice(nl + 1)) as Row[] }
}

const ids = (rows: { id: number }[]) => rows.map((r) => r.id)

const admin = createClient(SUPABASE_URL, SECRET_KEY, noSession)
const run = crypto.randomUUID().slice(0, 8)
const password = crypto.randomUUID()
const created: string[] = []

async function makeUser(label: string) {
  const email = `records-${label}-${run}@example.test`
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  assert(!error && data.user, `createUser failed: ${error?.message}`)
  created.push(data.user.id)
  const anon = createClient(SUPABASE_URL, PUBLISHABLE_KEY, noSession)
  const signIn = await anon.auth.signInWithPassword({ email, password })
  assert(!signIn.error && signIn.data.session, `sign-in failed: ${signIn.error?.message}`)
  return { id: data.user.id, token: signIn.data.session.access_token }
}

async function seed(userId: string, rows: Seed[]): Promise<Row[]> {
  const { data, error } = await admin.from('deployments').insert(rows.map((r) => ({ ...r, user_id: userId }))).select('id, function_name, status, error_code, region, bundle_size_kb, deployed_at')
  assert(!error && data, `seed failed: ${error?.message}`)
  return data as Row[]
}

const seedA: Seed[] = [
  { function_name: 'alpha', status: 'succeeded', error_code: null, region: 'us-east-1', bundle_size_kb: 101, deployed_at: '2026-12-01T10:00:00Z' },
  { function_name: 'alpha', status: 'failed', error_code: 'BOOT_ERROR', region: 'us-east-1', bundle_size_kb: 102, deployed_at: '2026-12-05T10:00:00Z' },
  { function_name: 'beta', status: 'failed', error_code: 'WORKER_LIMIT', region: 'eu-west-1', bundle_size_kb: 103, deployed_at: '2026-12-10T10:00:00Z' },
  { function_name: 'beta', status: 'succeeded', error_code: null, region: 'eu-west-1', bundle_size_kb: 104, deployed_at: '2026-12-15T10:00:00Z' },
  { function_name: 'alpha', status: 'failed', error_code: 'BOOT_ERROR', region: 'us-east-1', bundle_size_kb: 105, deployed_at: '2026-12-20T10:00:00Z' },
]
const seedB: Seed[] = [
  { function_name: 'alpha', status: 'failed', error_code: 'BOOT_ERROR', region: 'ap-south-1', bundle_size_kb: 901, deployed_at: '2026-12-06T10:00:00Z' },
  { function_name: 'gamma', status: 'succeeded', error_code: null, region: 'ap-south-1', bundle_size_kb: 902, deployed_at: '2026-12-12T10:00:00Z' },
  { function_name: 'gamma', status: 'failed', error_code: 'WORKER_LIMIT', region: 'ap-south-1', bundle_size_kb: 903, deployed_at: '2026-12-21T10:00:00Z' },
]

// One test with steps, so cleanup runs in `finally` even when a step fails.
Deno.test('query_records', async (t) => {
  let A: { id: string; token: string }
  let B: { id: string; token: string }
  let rowsA: Row[] = []
  let rowsB: Row[] = []
  try {
    A = await makeUser('a')
    B = await makeUser('b')
    rowsA = await seed(A.id, seedA)
    rowsB = await seed(B.id, seedB)
    const newestFirst = (rows: Row[]) => [...rows].sort((x, y) => Date.parse(y.deployed_at) - Date.parse(x.deployed_at) || y.id - x.id)
    const aById = (pred: (r: Row) => boolean) => ids(newestFirst(rowsA.filter(pred)))

    await t.step('A sees only A rows, newest first, and B only B rows', async () => {
      const a = await records({}, A.token)
      assertEquals(ids(a.rows), ids(newestFirst(rowsA)))
      assertEquals(a.header, 'Showing 5 of 5 deployments, newest first.')
      const b = await records({}, B.token)
      assertEquals(ids(b.rows), ids(newestFirst(rowsB)))
      assertEquals(b.header, 'Showing 3 of 3 deployments, newest first.')
    })

    await t.step('output rows have the listed columns and no user_id', async () => {
      const { rows } = await records({}, A.token)
      assertEquals(Object.keys(rows[0]).sort(), ['bundle_size_kb', 'deployed_at', 'error_code', 'function_name', 'id', 'region', 'status'])
      const out = await callTool('query_records', {}, A.token)
      assert(!out.text.includes('user_id'))
      assert(!out.text.includes(A.id))
    })

    await t.step('an extra user_id argument never changes what is returned', async () => {
      const out = await callTool('query_records', { user_id: B.id }, A.token)
      // Either ignored or rejected, but never B's rows.
      for (const r of rowsB) assert(!out.text.includes(`"id": ${r.id},`), 'leaked a B row')
      assert(!out.text.includes('ap-south-1'))
      if (!out.rpcError && !out.isError) {
        assertEquals(out.text.split('\n')[0], 'Showing 5 of 5 deployments, newest first.')
      }
    })

    await t.step('filters: status, function_name, error_code, since', async () => {
      assertEquals(ids((await records({ status: 'failed' }, A.token)).rows), aById((r) => r.status === 'failed'))
      assertEquals(ids((await records({ function_name: 'beta' }, A.token)).rows), aById((r) => r.function_name === 'beta'))
      assertEquals(ids((await records({ error_code: 'WORKER_LIMIT' }, A.token)).rows), aById((r) => r.error_code === 'WORKER_LIMIT'))
      assertEquals(
        ids((await records({ since: '2026-12-10T10:00:00Z' }, A.token)).rows),
        aById((r) => Date.parse(r.deployed_at) >= Date.parse('2026-12-10T10:00:00Z'))
      )
      // An offset other than Z is accepted and compared as an instant: 12:00+02:00 is 10:00Z.
      assertEquals(
        ids((await records({ since: '2026-12-15T12:00:00+02:00' }, A.token)).rows),
        aById((r) => Date.parse(r.deployed_at) >= Date.parse('2026-12-15T10:00:00Z'))
      )
      const combined = await records({ status: 'failed', function_name: 'alpha', error_code: 'BOOT_ERROR' }, A.token)
      assertEquals(ids(combined.rows), aById((r) => r.function_name === 'alpha' && r.status === 'failed'))
      const none = await records({ function_name: 'does-not-exist' }, A.token)
      assertEquals(none.header, 'No deployments matched.')
    })

    await t.step('limit trims rows and the header still shows the total', async () => {
      const { header, rows } = await records({ limit: 2 }, A.token)
      assertEquals(header, 'Showing 2 of 5 deployments, newest first.')
      assertEquals(ids(rows), ids(newestFirst(rowsA)).slice(0, 2))
      const f = await records({ limit: 1, status: 'failed' }, A.token)
      assertEquals(f.header, 'Showing 1 of 3 deployments, newest first.')
    })

    await t.step('invalid input is rejected', async () => {
      const bad: Record<string, unknown>[] = [
        { limit: 0 },
        { limit: 51 },
        { limit: 1.5 },
        { status: 'pending' },
        { function_name: '' },
        { function_name: 'x'.repeat(101) },
        { error_code: '' },
        { since: 'yesterday' },
        { since: '2026-12-01T00:00:00' }, // no offset
        { since: '2026-12-01' },
      ]
      for (const args of bad) {
        const out = await callTool('query_records', args, A.token)
        assert(out.rpcError || out.isError, `accepted ${JSON.stringify(args)}`)
        assert(!out.text.includes('Showing'), `returned rows for ${JSON.stringify(args)}`)
      }
    })

    await t.step('no token, garbage, tampered, publishable key and secret key all get the sign-in error', async () => {
      const [h, p, s] = A.token.split('.')
      const claims = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))
      claims.sub = B.id
      const forged = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      const attempts: [string, string | undefined][] = [
        ['no token', undefined],
        ['garbage', 'not-a-jwt'],
        ['tampered', `${h}.${forged}.${s}`],
        ['publishable key', PUBLISHABLE_KEY],
        ['secret key', SECRET_KEY],
      ]
      for (const [name, token] of attempts) {
        const out = await callTool('query_records', {}, token)
        assert(out.isError, `${name}: expected a tool error`)
        assertStringIncludes(out.text, SIGN_IN_ERROR)
        assertStringIncludes(out.text, 'Authorization: Bearer')
        assert(!out.text.includes('Showing'), `${name}: returned rows`)
        assert(!out.text.includes('ap-south-1') && !out.text.includes('us-east-1'), `${name}: returned data`)
      }
    })

    await t.step('concurrent calls as A and B never mix', async () => {
      const jobs = Array.from({ length: 12 }, (_, i) => {
        const who = i % 2 === 0 ? A : B
        return records({ limit: 50 }, who.token).then((r) => ({ who, r }))
      })
      for (const { who, r } of await Promise.all(jobs)) {
        const expected = who === A ? rowsA : rowsB
        assertEquals(ids(r.rows), ids(newestFirst(expected)))
      }
    })

    await t.step('search_docs still works with no token and with a garbage token', async () => {
      for (const token of [undefined, 'garbage']) {
        const out = await callTool('search_docs', { query: 'How do I set a secret for my deployed Edge Functions?', limit: 3 }, token)
        assert(!out.rpcError && !out.isError, `search_docs failed with ${token ?? 'no token'}`)
        assertStringIncludes(out.text, 'https://supabase.com/docs/guides/functions/secrets')
      }
    })

    await t.step('tools/list shows both tools as read-only, even without a token', async () => {
      const out = await rpc('tools/list', {})
      const tools = out.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[]
      for (const name of ['search_docs', 'query_records']) {
        const tool = tools.find((x) => x.name === name)
        assert(tool, `${name} not listed`)
        assertEquals(tool.annotations?.readOnlyHint, true)
      }
    })

    // These go straight to Postgres, because the tool's .eq('user_id') would hide a broken policy.
    const asUser = (token: string): SupabaseClient =>
      createClient(SUPABASE_URL, PUBLISHABLE_KEY, { ...noSession, accessToken: async () => token })
    const snapshot = async () => {
      const { data, error } = await admin.from('deployments').select('*').in('user_id', [A.id, B.id]).order('id')
      assert(!error)
      return data
    }

    await t.step('RLS: a user selecting with no filter gets only their own rows', async () => {
      const a = await asUser(A.token).from('deployments').select('id, user_id')
      assert(!a.error)
      assertEquals(ids(a.data!).sort(), ids(rowsA).sort())
      assert(a.data!.every((r) => r.user_id === A.id))
      const b = await asUser(B.token).from('deployments').select('id')
      assertEquals(ids(b.data!).sort(), ids(rowsB).sort())
    })

    await t.step('RLS: a user cannot insert, update or delete', async () => {
      const before = await snapshot()
      const a = asUser(A.token)
      const ins = await a.from('deployments').insert({ ...seedA[0], user_id: A.id }).select()
      assert(ins.error || ins.data?.length === 0, 'insert as A went through')
      const insB = await a.from('deployments').insert({ ...seedA[0], user_id: B.id }).select()
      assert(insB.error || insB.data?.length === 0, 'insert for B went through')
      const upd = await a.from('deployments').update({ status: 'failed', region: 'hacked' }).eq('id', rowsA[0].id).select()
      assert(upd.error || upd.data?.length === 0, 'update went through')
      const updB = await a.from('deployments').update({ region: 'hacked' }).eq('id', rowsB[0].id).select()
      assert(updB.error || updB.data?.length === 0, 'update of B row went through')
      const del = await a.from('deployments').delete().eq('id', rowsA[0].id).select()
      assert(del.error || del.data?.length === 0, 'delete went through')
      const delB = await a.from('deployments').delete().eq('id', rowsB[0].id).select()
      assert(delB.error || delB.data?.length === 0, 'delete of B row went through')
      assertEquals(await snapshot(), before)
    })

    await t.step('RLS: the publishable key alone cannot read', async () => {
      const anon = createClient(SUPABASE_URL, PUBLISHABLE_KEY, noSession)
      const { data, error } = await anon.from('deployments').select('id')
      assert(error, 'anon select was allowed')
      assertEquals(data, null)
    })
  } finally {
    // Delete only the users this run created. Their deployments cascade.
    for (const id of created) {
      const { error } = await admin.auth.admin.deleteUser(id)
      if (error) console.error(`could not delete test user ${id}: ${error.message}`)
    }
  }
})
