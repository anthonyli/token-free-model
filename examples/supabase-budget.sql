-- 可选的服务端共享额度。由管理员一次性安装，RPC 使用调用者权限。
begin;
create schema if not exists tfm_private;
revoke all on schema tfm_private from public, anon, authenticated;
grant usage on schema tfm_private to service_role;

create table if not exists tfm_private.counters (
  scope text not null check (scope in ('product', 'upstream')),
  budget_id text not null,
  period text not null,
  used bigint not null check (used >= 0),
  primary key (scope, budget_id, period)
);
create table if not exists tfm_private.leases (
  product_id text not null,
  request_id text not null,
  expires_at timestamptz not null,
  primary key (product_id, request_id)
);
create index if not exists leases_expiry on tfm_private.leases (product_id, expires_at);
alter table tfm_private.counters enable row level security;
alter table tfm_private.leases enable row level security;
revoke all on tfm_private.counters, tfm_private.leases from public, anon, authenticated, service_role;
grant select, insert, update on tfm_private.counters to service_role;
grant select, insert, delete on tfm_private.leases to service_role;

create or replace function public.tfm_budget_reserve(
  p_scope text, p_id text, p_quota jsonb, p_max_concurrency integer, p_request_id text, p_ttl_ms integer
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  instant timestamptz;
  day_key text;
  periods text[];
  limits bigint[];
begin
  if p_scope is null or p_scope not in ('product', 'upstream') or nullif(trim(p_id), '') is null
     or jsonb_typeof(p_quota) is distinct from 'object' then
    raise exception 'Invalid TF budget';
  end if;
  -- 同一产品或额度组在当前事务内串行扣减。拿到锁后再计算本地日历日期。
  perform pg_advisory_xact_lock(hashtextextended('tfm:' || p_scope || ':' || p_id, 0));
  instant := clock_timestamp();
  if (p_quota->>'expiresAt')::timestamptz <= instant then
    return '{"allowed":false,"reason":"expired"}';
  end if;
  if p_scope = 'product' then
    if nullif(trim(p_request_id), '') is null or coalesce(p_ttl_ms, 0) <= 0 or p_max_concurrency <= 0 then
      raise exception 'Invalid TF lease';
    end if;
    delete from tfm_private.leases where product_id = p_id and expires_at <= instant;
    -- 同一个在途请求的 RPC 重试不会再次扣减产品预算或延长租期。
    if exists (select from tfm_private.leases where product_id = p_id and request_id = p_request_id) then
      return '{"allowed":true}';
    end if;
    if p_max_concurrency is not null
       and (select count(*) from tfm_private.leases where product_id = p_id) >= p_max_concurrency then
      return '{"allowed":false,"reason":"busy"}';
    end if;
  end if;

  day_key := to_char(instant at time zone coalesce(p_quota->>'timeZone', 'UTC'), 'YYYY-MM-DD');
  periods := array['all', left(day_key, 7), day_key];
  limits := array[(p_quota->>'totalRequests')::bigint, (p_quota->>'monthlyRequests')::bigint,
                  (p_quota->>'dailyRequests')::bigint];
  if exists (
    select from unnest(periods, limits) as cap(period, maximum)
    left join tfm_private.counters c on c.scope = p_scope and c.budget_id = p_id and c.period = cap.period
    where coalesce(c.used, 0) >= cap.maximum
  ) then
    return '{"allowed":false,"reason":"exhausted"}';
  end if;

  -- 上游按每次实际尝试扣减，不按产品请求 ID 去重。
  insert into tfm_private.counters as c (scope, budget_id, period, used)
    select p_scope, p_id, cap.period, 1 from unnest(periods, limits) as cap(period, maximum)
    where cap.maximum is not null
    on conflict (scope, budget_id, period) do update set used = c.used + 1;
  if p_scope = 'product' then
    insert into tfm_private.leases values (p_id, p_request_id, instant + p_ttl_ms * interval '1 ms');
  end if;
  return '{"allowed":true}';
end;
$$;

create or replace function public.tfm_budget_release(p_id text, p_request_id text)
returns void language sql security invoker set search_path = '' as $$
  delete from tfm_private.leases where product_id = p_id and request_id = p_request_id;
$$;

revoke execute on function public.tfm_budget_reserve(text, text, jsonb, integer, text, integer),
  public.tfm_budget_release(text, text) from public, anon, authenticated;
grant execute on function public.tfm_budget_reserve(text, text, jsonb, integer, text, integer),
  public.tfm_budget_release(text, text) to service_role;
commit;
