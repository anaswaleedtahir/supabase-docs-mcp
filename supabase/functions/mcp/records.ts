// query_records: the input schema, the query and the output formatting.
import type { AuthInfo } from 'npm:@modelcontextprotocol/server@^2.0.0'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { z } from 'npm:zod@^4.3.6'

// Only these filters exist. There is no way to pass SQL, column names or a user id.
export const recordsInput = z.object({
  status: z.enum(['succeeded', 'failed']).optional().describe('Only deploys with this outcome'),
  function_name: z.string().min(1).max(100).optional().describe('Exact Edge Function name'),
  error_code: z.string().min(1).max(100).optional().describe('Exact error code, for example BOOT_ERROR'),
  since: z.iso.datetime({ offset: true }).optional().describe('Only deploys at or after this ISO 8601 time, for example 2026-12-01T00:00:00Z'),
  limit: z.number().int().min(1).max(50).default(20).describe('How many deploys to return, newest first'),
})
export type RecordsInput = z.infer<typeof recordsInput>

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const COLUMNS = 'id, function_name, status, error_code, region, bundle_size_kb, deployed_at'

export async function queryRecords(
  input: RecordsInput,
  auth: AuthInfo,
  url: string,
  publishableKey: string
): Promise<ToolResult> {
  const userId = auth.extra?.userId as string
  // A new client per call, with the caller's token: Postgres runs the query as that user,
  // so row level security decides what comes back.
  const client = createClient(url, publishableKey, { accessToken: async () => auth.token })

  // The index uses this filter and it is a second layer. RLS is the actual boundary.
  let query = client
    .from('deployments')
    .select(COLUMNS, { count: 'exact' })
    .eq('user_id', userId)
  if (input.status) query = query.eq('status', input.status)
  if (input.function_name) query = query.eq('function_name', input.function_name)
  if (input.error_code) query = query.eq('error_code', input.error_code)
  if (input.since) query = query.gte('deployed_at', input.since)

  const { data, count, error } = await query
    .order('deployed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(input.limit)

  if (error) {
    console.error('query_records failed:', error.message)
    return { isError: true, content: [{ type: 'text', text: 'Could not read deployments. Try again later.' }] }
  }
  if (!data || data.length === 0) return { content: [{ type: 'text', text: 'No deployments matched.' }] }

  const text = `Showing ${data.length} of ${count ?? data.length} deployments, newest first.\n${JSON.stringify(data, null, 2)}`
  return { content: [{ type: 'text', text }] }
}
