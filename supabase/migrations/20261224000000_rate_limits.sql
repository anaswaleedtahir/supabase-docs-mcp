-- Search limits for the hosted server, where search_docs is public.
-- One row per counter: a hashed caller address, or 'all' for the whole server.

create table public.rate_limits (
  key text primary key,
  window_start timestamptz not null,
  hits int not null
);

-- Only the server may touch the counters. Otherwise anyone could reset theirs or use up someone else's.
alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from public, anon, authenticated;
grant select, insert, update, delete on public.rate_limits to service_role;

-- Counts one hit and says whether it is within the limit. A single upsert, so parallel calls cannot slip past.
create function public.hit_rate_limit(p_key text, p_max int, p_window interval)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  allowed boolean;
begin
  -- Forget callers that have been gone for two days. Skips locked rows, so calls never wait on each other here.
  delete from public.rate_limits
  where key in (
    select r.key from public.rate_limits r
    where r.window_start < now() - interval '2 days' and r.key <> p_key
    limit 100
    for update skip locked
  );

  insert into public.rate_limits as r (key, window_start, hits)
  values (p_key, now(), 1)
  on conflict (key) do update set
    window_start = case when r.window_start <= now() - p_window then now() else r.window_start end,
    hits = case when r.window_start <= now() - p_window then 1 else least(r.hits, p_max) + 1 end
  returning r.hits <= p_max into allowed;
  return allowed;
end;
$$;

revoke execute on function public.hit_rate_limit(text, int, interval) from public, anon, authenticated;
grant execute on function public.hit_rate_limit(text, int, interval) to service_role;
