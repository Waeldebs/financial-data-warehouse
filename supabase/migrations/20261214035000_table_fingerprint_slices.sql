-- Sliced table fingerprint for the idempotency test: fund_holdings (1M rows) cannot be
-- hashed within the API's 8 s statement timeout. Slice k of n covers a contiguous range
-- of heap pages (TID range scan); the last slice is open-ended. The sum over all slices
-- equals the whole-table fingerprint, whatever page a row lives on.
-- Bookkeeping columns that record when a loader last ran (last_fetched_at, ...) are left
-- out: a no-op re-run may touch them, it must not touch anything else.
create or replace function public.table_fingerprint(p_table text, p_k integer, p_n integer)
returns table (table_name text, row_count bigint, fingerprint numeric)
language plpgsql stable set search_path = '' as $$
declare
    v_pages bigint;
    v_lo bigint;
    v_hi bigint;
    v_skip text[];
begin
    if p_table not in ('fund_holdings', 'fund_holding_dates', 'fund_daily_totals', 'securities',
                       'security_attributes', 'price_series', 'security_price_map',
                       'daily_prices', 'corporate_actions') then
        raise exception 'table % not allowed', p_table;
    end if;
    if p_n < 1 or p_k < 0 or p_k >= p_n then
        raise exception 'bad slice %/%', p_k, p_n;
    end if;
    v_pages := pg_catalog.pg_relation_size(format('public.%I', p_table)::regclass) / 8192;
    v_lo := v_pages * p_k / p_n;
    v_hi := case when p_k = p_n - 1 then 4294967294 else v_pages * (p_k + 1) / p_n end;
    select array_agg(c.column_name::text) into v_skip from information_schema.columns c
    where c.table_schema = 'public' and c.table_name = p_table
      and c.column_name in ('last_fetched_at', 'last_fetch_mode', 'checked_at', 'fetched_at', 'loaded_at', 'updated_at');
    return query execute format(
        'select %L::text, count(*), coalesce(sum(hashtextextended(%s, 0)::numeric), 0) from public.%I t
         where t.ctid >= format(''(%%s,0)'', $1)::tid and t.ctid < format(''(%%s,0)'', $2)::tid',
        p_table,
        case when v_skip is null then 't::text' else format('(to_jsonb(t) - %L::text[])::text', v_skip) end,
        p_table) using v_lo, v_hi;
end;
$$;
revoke all on function public.table_fingerprint(text, integer, integer) from public, anon, authenticated;
grant execute on function public.table_fingerprint(text, integer, integer) to service_role;
