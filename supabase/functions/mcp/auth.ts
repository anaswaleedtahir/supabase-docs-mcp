// Verifies the caller's Supabase Auth access token. verify_jwt is off for this function, so
// the check happens here. Only a signed-in user's JWT is accepted: legacy service_role JWTs
// bypass row level security, and anon JWTs and API keys are not users.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'
import type { AuthInfo } from 'npm:@modelcontextprotocol/server@^2.0.0'

export async function getAuthInfo(req: Request, supabase: SupabaseClient): Promise<AuthInfo | undefined> {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization')?.trim() ?? '')
  if (!match) return undefined
  const token = match[1]

  try {
    // getClaims checks the signature, so claims are never read from an unverified token.
    const { data, error } = await supabase.auth.getClaims(token)
    const claims = data?.claims
    if (error || !claims) return undefined
    if (claims.role !== 'authenticated') return undefined
    if (typeof claims.sub !== 'string' || claims.sub === '') return undefined
    return { token, clientId: claims.sub, scopes: [], expiresAt: claims.exp, extra: { userId: claims.sub } }
  } catch {
    return undefined
  }
}
