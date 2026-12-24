// Limits search_docs on the hosted server, where anyone can call it without a token.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'

export const PER_CALLER_HOURLY = 60
export const TOTAL_DAILY = 5000

// The hosted platform serves functions over https and the local stack does not.
// Local tests and benchmarks send hundreds of searches, so they are not limited.
export const isHosted = (supabaseUrl: string) => supabaseUrl.startsWith('https://')

// Cloudflare sets cf-connecting-ip itself. x-forwarded-for can carry values the caller made up, so it comes second.
export function callerAddress(headers: Headers | undefined): string {
  return headers?.get('cf-connecting-ip')?.trim() || headers?.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown'
}

// Keyed with a server secret, so the stored value cannot be turned back into an address by trying them all.
export async function callerKey(address: string, secret: string): Promise<string> {
  const encode = (s: string) => new TextEncoder().encode(s)
  const key = await crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, encode(address))
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, '0')).join('')
}

// Returns why the search is refused, or null when it may go ahead. `admin` needs the secret key.
export async function searchRefusal(admin: SupabaseClient, headers: Headers | undefined, secret: string): Promise<string | null> {
  const hit = async (p_key: string, p_max: number, p_window: string) => {
    const { data, error } = await admin.rpc('hit_rate_limit', { p_key, p_max, p_window })
    if (error) throw new Error(`rate limit check failed: ${error.message}`)
    return data === true
  }
  // The caller's own limit comes first, so refused searches do not count towards the shared one.
  if (!(await hit(await callerKey(callerAddress(headers), secret), PER_CALLER_HOURLY, '1 hour'))) {
    return `Search limit reached: ${PER_CALLER_HOURLY} searches an hour. Try again later.`
  }
  if (!(await hit('all', TOTAL_DAILY, '1 day'))) {
    return 'This public server has reached its search limit for today. Try again tomorrow, or run it yourself: https://github.com/anaswaleedtahir/supabase-docs-mcp'
  }
  return null
}
