insert into public.data_sources (code, name, base_url)
values ('fnspid', 'FNSPID dataset (Hugging Face Zihan1004/FNSPID, CC BY-NC 4.0)', 'https://huggingface.co/datasets/Zihan1004/FNSPID')
on conflict (code) do nothing;

-- Idempotent batch insert of headlines and their security links.
-- p_rows: [{provider_id, published_at, headline, url, publisher, n_symbols,
--           links: [{security_id, symbol_raw}]}]
-- Existing articles/links are left untouched (a re-run inserts nothing).
create or replace function public.ingest_news(p_source text, p_rows jsonb)
returns table (articles_inserted integer, links_inserted integer)
language plpgsql security definer set search_path = '' as $$
declare v_src smallint; v_a integer; v_l integer;
begin
    select source_id into v_src from public.data_sources where code = p_source;
    if v_src is null then raise exception 'unknown source %', p_source; end if;

    insert into public.news_articles (source_id, provider_id, published_at, headline, url, publisher, n_symbols)
    select v_src, r->>'provider_id', (r->>'published_at')::timestamptz, r->>'headline',
           nullif(r->>'url', ''), nullif(r->>'publisher', ''), coalesce((r->>'n_symbols')::smallint, 0)
    from jsonb_array_elements(p_rows) r
    on conflict (source_id, provider_id) do nothing;
    get diagnostics v_a = row_count;

    insert into public.news_article_securities (article_id, security_id, symbol_raw)
    select a.article_id, (l->>'security_id')::integer, l->>'symbol_raw'
    from jsonb_array_elements(p_rows) r
    cross join jsonb_array_elements(r->'links') l
    join public.news_articles a on a.source_id = v_src and a.provider_id = r->>'provider_id'
    on conflict (article_id, security_id) do nothing;
    get diagnostics v_l = row_count;

    return query select v_a, v_l;
end $$;
revoke all on function public.ingest_news(text, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_news(text, jsonb) to service_role;

-- Headlines per security, mapped to the session they can first affect (16:00 ET close).
create or replace view public.news_by_security with (security_invoker = true) as
select l.security_id, a.article_id, a.source_id, a.published_at, a.headline, a.url, a.publisher,
       a.n_symbols, public.session_for_ts(a.published_at) as session_date
from public.news_article_securities l
join public.news_articles a using (article_id);
