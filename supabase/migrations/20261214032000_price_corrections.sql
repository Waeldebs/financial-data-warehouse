-- Deterministic repairs of impossible vendor bars, with the original values kept.
-- Rule 'ohlc_bounds': high = max(open, high, low, close), low = min(open, high, low, close).
-- Applied by scripts/yahoo_prices.py before loading, so every re-run produces the same
-- repaired bar (idempotent) and this table records what the vendor actually sent.
create table if not exists public.price_corrections (
    series_id    integer not null references public.price_series on delete cascade,
    trade_date   date not null,
    field        text not null check (field in ('open', 'high', 'low', 'close')),
    vendor_value double precision not null,
    stored_value double precision not null,
    rule         text not null,
    first_seen   timestamptz not null default now(),
    primary key (series_id, trade_date, field)
);
alter table public.price_corrections enable row level security;
