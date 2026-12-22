// Token rules for query_records, offline. The live tests cannot cover the role check: they have no
// signed service_role JWT, and without the check such a token reads every user's rows.
import { assertEquals } from 'jsr:@std/assert@1'
import { getAuthInfo } from '../supabase/functions/mcp/auth.ts'

// Stands in for supabase.auth.getClaims and records which tokens it was asked to verify.
function fakeClient(result: unknown) {
  const seen: string[] = []
  const getClaims = (token: string) => {
    seen.push(token)
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  }
  // deno-lint-ignore no-explicit-any
  return { client: { auth: { getClaims } } as any, seen }
}

const withAuth = (value?: string) =>
  new Request('http://localhost/mcp', { headers: value === undefined ? {} : { Authorization: value } })
const verified = (claims: Record<string, unknown>) => ({ data: { claims }, error: null })

Deno.test('accepts a verified signed-in user', async () => {
  const { client, seen } = fakeClient(verified({ role: 'authenticated', sub: 'user-a', exp: 123 }))
  assertEquals(await getAuthInfo(withAuth('bearer tok'), client), {
    token: 'tok',
    clientId: 'user-a',
    scopes: [],
    expiresAt: 123,
    extra: { userId: 'user-a' },
  })
  assertEquals(seen, ['tok'])
})

for (const role of ['service_role', 'supabase_admin', 'postgres', 'anon', '', undefined]) {
  Deno.test(`rejects a validly signed token with role ${JSON.stringify(role)}`, async () => {
    const { client } = fakeClient(verified({ role, sub: 'user-a', exp: 123 }))
    assertEquals(await getAuthInfo(withAuth('Bearer tok'), client), undefined)
  })
}

const failures: [string, unknown][] = [
  ['a missing sub', verified({ role: 'authenticated' })],
  ['an empty sub', verified({ role: 'authenticated', sub: '' })],
  ['a verification error', { data: { claims: { role: 'authenticated', sub: 'user-a' } }, error: new Error('bad signature') }],
  ['no claims', { data: null, error: null }],
  ['a verifier that throws', new Error('network')],
]
for (const [name, result] of failures) {
  Deno.test(`rejects ${name}`, async () => {
    assertEquals(await getAuthInfo(withAuth('Bearer tok'), fakeClient(result).client), undefined)
  })
}

Deno.test('does not call the verifier without a single Bearer token', async () => {
  const { client, seen } = fakeClient(verified({ role: 'authenticated', sub: 'user-a' }))
  for (const value of [undefined, '', 'Bearer', 'Basic abc', 'Bearer one two']) {
    assertEquals(await getAuthInfo(withAuth(value), client), undefined)
  }
  assertEquals(seen, [])
})
