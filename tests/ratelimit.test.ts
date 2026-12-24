// Rate limit tests: the caller rules offline, then the counter in the local database.
// Needs the local stack, like records.test.ts. Run: deno task test:records
import { assert, assertEquals, assertNotEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'
import { callerAddress, callerKey, isHosted, PER_CALLER_HOURLY, searchRefusal } from '../supabase/functions/mcp/ratelimit.ts'

const url = Deno.env.get('SUPABASE_URL')!
const host = new URL(url).hostname
if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`Refusing to run against ${host}`)
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }
const admin = createClient(url, Deno.env.get('SUPABASE_SECRET_KEY')!, noSession)
const anon = createClient(url, Deno.env.get('SUPABASE_PUBLISHABLE_KEY')!, noSession)

Deno.test('only the hosted server is limited', () => {
  assert(isHosted('https://abc.supabase.co'))
  assert(!isHosted('http://kong:8000'))
})

Deno.test('a made-up x-forwarded-for does not hide the real caller', () => {
  assertEquals(callerAddress(new Headers({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' })), '203.0.113.7')
  assertEquals(callerAddress(new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })), '203.0.113.7')
  assertEquals(callerAddress(new Headers()), 'unknown')
})

Deno.test('the stored key depends on the secret and does not contain the address', async () => {
  const key = await callerKey('203.0.113.7', 'a')
  assertEquals(key, await callerKey('203.0.113.7', 'a'))
  assertNotEquals(key, await callerKey('203.0.113.7', 'b'))
  assert(!key.includes('203'))
})

Deno.test('searchRefusal checks the caller first, then the shared limit', async () => {
  const fake = (answers: boolean[], calls: string[]) =>
    ({ rpc: (_: string, a: { p_key: string }) => (calls.push(a.p_key), Promise.resolve({ data: answers.shift(), error: null })) }) as unknown as SupabaseClient
  const headers = new Headers({ 'cf-connecting-ip': '203.0.113.7' })
  let calls: string[] = []
  assertEquals(await searchRefusal(fake([true, true], calls), headers, 's'), null)
  assertEquals(calls[1], 'all')
  calls = []
  assertStringIncludes((await searchRefusal(fake([false], calls), headers, 's'))!, `${PER_CALLER_HOURLY} searches an hour`)
  assertEquals(calls.length, 1)
  assertStringIncludes((await searchRefusal(fake([true, false], []), headers, 's'))!, 'for today')
})

Deno.test('hit_rate_limit counts, holds under parallel calls, resets, and is closed to the public', async () => {
  const key = `test-${crypto.randomUUID()}`
  const hit = async (window: string) => {
    const { data, error } = await admin.rpc('hit_rate_limit', { p_key: key, p_max: 5, p_window: window })
    assert(!error, error?.message)
    return data as boolean
  }
  try {
    const results = await Promise.all(Array.from({ length: 12 }, () => hit('1 hour')))
    assertEquals(results.filter(Boolean).length, 5)
    assertEquals(await hit('1 hour'), false)
    // The window has passed, so counting starts again.
    assertEquals(await hit('0 seconds'), true)

    const call = await anon.rpc('hit_rate_limit', { p_key: key, p_max: 5, p_window: '1 hour' })
    assert(call.error, 'the publishable key could call hit_rate_limit')
    const read = await anon.from('rate_limits').select('key')
    assert(read.error, 'the publishable key could read rate_limits')
  } finally {
    await admin.from('rate_limits').delete().eq('key', key)
  }
})
