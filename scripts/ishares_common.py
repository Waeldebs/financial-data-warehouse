"""Shared iShares constants, paths and the raw-payload parser."""
from __future__ import annotations

import datetime as dt
import gzip
import hashlib
import json
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw" / "ishares"

SOURCE_CODE = "ishares"
# Funds we ingest. portfolio_id is iShares' internal product id (from the product URL).
FUNDS = {
    "IVV": {
        "portfolio_id": 239726,
        "name": "iShares Core S&P 500 ETF",
        "product_url": "https://www.ishares.com/us/products/239726/ishares-core-sp-500-etf",
    },
}

API = "https://www.ishares.com/varnish-api/blk-one01-product-data/product-data/api/v2/get-product-data"


def holdings_url(portfolio_id: int, day: dt.date) -> str:
    q = {
        "appSubType": "ISHARES", "appType": "PRODUCT_PAGE", "component": "holdings.all",
        "locale": "en_US", "portfolioId": str(portfolio_id), "targetSite": "us-ishares",
        "userType": "individual", "excludeContent": "true", "asOfDate": day.strftime("%Y%m%d"),
    }
    return f"{API}?{urlencode(q)}"


def raw_path(fund: str, day: dt.date) -> Path:
    return RAW_DIR / fund / f"{day:%Y%m%d}.json.gz"


def _blank(v):
    return v is None or (isinstance(v, str) and v.strip() in ("", "-"))


def _s(v):
    return None if _blank(v) else str(v).strip()


def _n(v):
    if _blank(v):
        return None
    try:
        return float(str(v).replace(",", "").replace("%", "")) if not isinstance(v, (int, float)) else v
    except ValueError:
        return None


def _d(v):
    if _blank(v):
        return None
    s = str(int(v)) if isinstance(v, (int, float)) else str(v)
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) == 8 and s.isdigit() else None


def security_key(r: dict) -> str:
    """Stable identity of an instrument across dates and ticker changes.

    Prefers global identifiers (ISIN > CUSIP > SEDOL). Cash, futures and similar
    lines have none, so they fall back to asset class + ticker + name.
    """
    for k in ("isin", "cusip", "sedol"):
        if r[k]:
            return f"{k.upper()}:{r[k]}"
    return f"OTHER:{r['asset_class']}|{r['ticker']}|{r['name']}"


def load_raw(path: Path) -> tuple[bytes, dict]:
    data = path.read_bytes()
    return data, json.loads(gzip.decompress(data))


def parse_holdings(payload: dict, requested: dt.date) -> tuple[str | None, list[dict]]:
    """Return (as_of_date reported by iShares, rows). Rows keep every raw field."""
    dp = (payload.get("componentsByNameMap", {}).get("holdings", {})
          .get("containersByNameMap", {}).get("all", {}).get("dataPointsByNameMap", {}))

    def col(name):
        v = dp.get(name, {}).get("value")
        return v if isinstance(v, list) else []

    n = max((len(col(c)) for c in ("ticker", "issueName", "unitsHeld")), default=0)
    as_of = _d(dp.get("asOfDate", {}).get("value"))
    if n == 0:
        return as_of, []
    if as_of != requested.isoformat():
        raise ValueError(f"payload as-of {as_of} != requested {requested} but has {n} rows")

    def c(name, i):
        v = col(name)
        return v[i] if i < len(v) else None

    rows = []
    for i in range(n):
        r = {
            "position": i + 1,
            "ticker": _s(c("ticker", i)),
            "name": _s(c("issueName", i)),
            "sector": _s(c("sectorName", i)),
            "asset_class": _s(c("assetClass", i)),
            "security_type": _s(c("cfdSecType", i)),
            "exchange": _s(c("exchange", i)),
            "country": _s(c("countryOfRisk", i)),
            "currency": _s(c("currencyCode", i)),
            "isin": _s(c("isin", i)),
            "cusip": _s(c("cusip", i)),
            "sedol": _s(c("sedol", i)),
            "units_held": _n(c("unitsHeld", i)),
            "price": _n(c("unitPrice", i)),
            "market_value": _n(c("ceMarketValue", i)) if _n(c("ceMarketValue", i)) is not None else _n(c("marketValue", i)),
            "notional_value": _n(c("ceNotionalValue", i)) if _n(c("ceNotionalValue", i)) is not None else _n(c("notionalValue", i)),
            "weight_pct": _n(c("marketWeight", i)) if _n(c("marketWeight", i)) is not None else _n(c("holdingPercent", i)),
            "notional_weight_pct": _n(c("notionalWeight", i)),
            "fx_rate": _n(c("localFxRate", i)),
            "accrual_date": _d(c("accrualDate", i)),
        }
        r["security_key"] = security_key(r)
        rows.append(r)
    return as_of, rows


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()
