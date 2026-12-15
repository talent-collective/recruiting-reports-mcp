-- Usage counters for the Talent Collective Recruiting Report MCP (lib/usage.js).
-- Paste once in the Supabase SQL Editor of the project the server will write to.
-- Safe to re-run.
--
-- Stores counts only: day (Pacific), kind ('tool' or 'connect'), name (tool
-- name or client app name) and a count. No queries, IPs or user details.
--
-- The server uses the project's anon / publishable key, not the service key.
-- That key can only call mcp_usage_add (add counts) and mcp_usage_monthly
-- (read monthly totals). The table itself is closed to it by row level
-- security with no policies.

create table if not exists public.mcp_usage_daily (
  day  date   not null,
  kind text   not null check (kind in ('tool', 'connect')),
  name text   not null check (char_length(name) between 1 and 40),
  n    bigint not null default 0 check (n >= 0),
  primary key (day, kind, name)
);

alter table public.mcp_usage_daily enable row level security;

-- Add a batch of counts. Each row: {"day":"2026-12-15","kind":"tool","name":"get_stat","n":3}
create or replace function public.mcp_usage_add(p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'p_rows must be an array of at most 500 rows';
  end if;

  -- Rows are summed first, so a batch may repeat a (day, kind, name).
  insert into public.mcp_usage_daily as u (day, kind, name, n)
  select day, kind, name, sum(n)
  from (
    select (r->>'day')::date as day,
           r->>'kind' as kind,
           left(r->>'name', 40) as name,
           least(greatest((r->>'n')::bigint, 0), 10000) as n
    from jsonb_array_elements(p_rows) as r
    where r->>'kind' in ('tool', 'connect')
      and coalesce(r->>'name', '') <> ''
  ) rows
  where day between current_date - 2 and current_date + 1
  group by day, kind, name
  on conflict (day, kind, name) do update set n = u.n + excluded.n;
end;
$$;

-- Monthly totals (Pacific months), newest first.
create or replace function public.mcp_usage_monthly()
returns table (month text, kind text, name text, n bigint)
language sql
security definer
set search_path = public
stable
as $$
  select to_char(day, 'YYYY-MM') as month, kind, name, sum(n)::bigint as n
  from public.mcp_usage_daily
  group by 1, 2, 3
  order by 1 desc, 2, 4 desc;
$$;

revoke all on function public.mcp_usage_add(jsonb) from public;
revoke all on function public.mcp_usage_monthly() from public;
grant execute on function public.mcp_usage_add(jsonb) to anon, authenticated, service_role;
grant execute on function public.mcp_usage_monthly() to anon, authenticated, service_role;

-- To read it here instead: select * from public.mcp_usage_monthly();
