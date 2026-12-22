-- Week 2: per-user records for the query_records tool.
-- Each row is one deploy of an Edge Function, owned by one user. Row level security is the
-- boundary: the tool queries with the caller's own token, so Postgres decides what they can see.

create table public.deployments (
  id bigint primary key generated always as identity,
  user_id uuid not null references auth.users (id) on delete cascade,
  function_name text not null check (char_length(function_name) between 1 and 100),
  status text not null check (status in ('succeeded', 'failed')),
  error_code text,                      -- e.g. BOOT_ERROR; only on failed deploys
  region text not null,
  bundle_size_kb int not null check (bundle_size_kb >= 0),
  deployed_at timestamptz not null default now(),
  check (status = 'failed' or error_code is null)
);

-- Serves both the RLS filter and the newest-first order.
create index deployments_user_deployed_idx on public.deployments (user_id, deployed_at desc, id desc);

alter table public.deployments enable row level security;

-- Start from no access: default privileges may grant anon and authenticated everything,
-- and RLS does not cover TRUNCATE.
revoke all on public.deployments from public, anon, authenticated;
grant select on public.deployments to authenticated;
grant all on public.deployments to service_role;

-- The only policy. No insert, update or delete policy or grant, so users can never write.
create policy "Users read their own deployments"
  on public.deployments for select
  to authenticated
  using ((select auth.uid()) = user_id);
