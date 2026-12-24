// Creates a demo user with sample deploys, signs them in and prints the command that connects
// Claude Code as that user. Local stack only. Run it again for a fresh token; the rows are replaced.
// Run: deno task demo
import { createClient } from 'npm:@supabase/supabase-js@2'

const EMAIL = 'demo@example.test'
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }

// The error codes are ones the docs explain, so an agent can find a failure with query_records
// and then look up the fix with search_docs.
export const SAMPLE_DEPLOYS = [
  { hoursAgo: 2, function_name: 'send-receipt', status: 'failed', error_code: 'BOOT_ERROR', region: 'eu-west-1', bundle_size_kb: 412 },
  { hoursAgo: 26, function_name: 'resize-image', status: 'succeeded', error_code: null, region: 'us-east-1', bundle_size_kb: 2210 },
  { hoursAgo: 29, function_name: 'resize-image', status: 'failed', error_code: 'WORKER_RESOURCE_LIMIT', region: 'us-east-1', bundle_size_kb: 8740 },
  { hoursAgo: 51, function_name: 'send-receipt', status: 'succeeded', error_code: null, region: 'eu-west-1', bundle_size_kb: 398 },
  { hoursAgo: 98, function_name: 'stripe-webhook', status: 'succeeded', error_code: null, region: 'us-east-1', bundle_size_kb: 356 },
  { hoursAgo: 99, function_name: 'stripe-webhook', status: 'failed', error_code: 'BOOT_ERROR', region: 'us-east-1', bundle_size_kb: 355 },
  { hoursAgo: 170, function_name: 'resize-image', status: 'succeeded', error_code: null, region: 'us-east-1', bundle_size_kb: 2105 },
  { hoursAgo: 340, function_name: 'send-receipt', status: 'succeeded', error_code: null, region: 'eu-west-1', bundle_size_kb: 391 },
]

export async function setUpDemo(url: string, secretKey: string, publishableKey: string, email = EMAIL) {
  // This creates a user and prints a working token, so never let it touch a hosted project.
  const host = new URL(url).hostname
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Refusing to run: SUPABASE_URL host must be 127.0.0.1 or localhost, got "${host}"`)
  }

  const admin = createClient(url, secretKey, noSession)
  const { error: createError } = await admin.auth.admin.createUser({ email, email_confirm: true })
  if (createError && createError.code !== 'email_exists') throw new Error(`creating the user failed: ${createError.message}`)

  // Signs in with a one-time token instead of a password, so there is no password to leak. No email is sent.
  const link = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  if (link.error) throw new Error(`creating the sign-in token failed: ${link.error.message}`)
  const signIn = await createClient(url, publishableKey, noSession).auth.verifyOtp({
    type: 'magiclink',
    token_hash: link.data.properties.hashed_token,
  })
  if (signIn.error || !signIn.data.session) throw new Error(`sign-in failed: ${signIn.error?.message}`)

  const userId = link.data.user.id
  const { error: deleteError } = await admin.from('deployments').delete().eq('user_id', userId)
  if (deleteError) throw new Error(`removing old sample deploys failed: ${deleteError.message}`)
  const { error: insertError } = await admin.from('deployments').insert(
    SAMPLE_DEPLOYS.map(({ hoursAgo, ...row }) => ({
      ...row,
      user_id: userId,
      deployed_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    }))
  )
  if (insertError) throw new Error(`adding sample deploys failed: ${insertError.message}`)
  return { userId, token: signIn.data.session.access_token }
}

if (import.meta.main) {
  const [url, secretKey, publishableKey] = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY'].map((name) => {
    const value = Deno.env.get(name)
    if (!value) throw new Error(`${name} is missing from .env`)
    return value
  })
  const { token } = await setUpDemo(url, secretKey, publishableKey)
  console.log(`Added ${SAMPLE_DEPLOYS.length} sample deploys for ${EMAIL}. Connect Claude Code as that user (the token lasts an hour):

claude mcp remove supabase-docs
claude mcp add --transport http supabase-docs ${url}/functions/v1/mcp --header "Authorization: Bearer ${token}"

Then ask: Why did my last Edge Function deploy fail, and how do I fix it?`)
}
