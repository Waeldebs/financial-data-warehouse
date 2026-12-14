"""Offline unit tests for the pure helpers in scripts/ (no network, no database).

Run: python -m unittest discover -s tests   (or ./tests/run.sh unit)
"""
from __future__ import annotations

import datetime as dt
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import ishares_common as ic  # noqa: E402


def payload(as_of: str, cols: dict) -> dict:
    dp = {"asOfDate": {"value": as_of}}
    dp.update({k: {"value": v} for k, v in cols.items()})
    return {"componentsByNameMap": {"holdings": {"containersByNameMap": {"all": {"dataPointsByNameMap": dp}}}}}


class IsharesParsing(unittest.TestCase):
    def test_security_key_priority(self):
        base = {"isin": None, "cusip": None, "sedol": None, "asset_class": "Cash", "ticker": "USD", "name": "USD CASH"}
        self.assertEqual(ic.security_key({**base, "isin": "US0378331005", "cusip": "037833100"}), "ISIN:US0378331005")
        self.assertEqual(ic.security_key({**base, "cusip": "037833100"}), "CUSIP:037833100")
        self.assertEqual(ic.security_key({**base, "sedol": "2046251"}), "SEDOL:2046251")
        self.assertEqual(ic.security_key(base), "OTHER:Cash|USD|USD CASH")

    def test_number_and_date_cleaning(self):
        self.assertEqual(ic._n("1,234.5"), 1234.5)
        self.assertEqual(ic._n("6.1%"), 6.1)
        self.assertIsNone(ic._n("-"))
        self.assertIsNone(ic._n("n/a"))
        self.assertEqual(ic._d(20240327), "2024-03-27")
        self.assertIsNone(ic._d("2024"))

    def test_parse_holdings(self):
        p = payload("20240327", {
            "ticker": ["AAPL", "XTSLA"], "issueName": ["APPLE INC", "BLK CSH FND"],
            "assetClass": ["Equity", "Money Market"], "isin": ["US0378331005", "-"],
            "unitsHeld": ["1,000", 5], "unitPrice": [170.5, 1], "marketWeight": [7.1, None],
            "holdingPercent": [None, 0.2],
        })
        as_of, rows = ic.parse_holdings(p, dt.date(2024, 3, 27))
        self.assertEqual(as_of, "2024-03-27")
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["security_key"], "ISIN:US0378331005")
        self.assertEqual(rows[0]["units_held"], 1000.0)
        self.assertEqual(rows[1]["weight_pct"], 0.2)          # falls back to holdingPercent
        self.assertTrue(rows[1]["security_key"].startswith("OTHER:Money Market|XTSLA"))

    def test_parse_holdings_empty_and_wrong_date(self):
        self.assertEqual(ic.parse_holdings(payload("20240101", {}), dt.date(2024, 1, 1)), ("2024-01-01", []))
        with self.assertRaises(ValueError):    # stale file served for another date
            ic.parse_holdings(payload("20240326", {"ticker": ["AAPL"]}), dt.date(2024, 3, 27))


class YahooHelpers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import yahoo_prices
        except ImportError as e:  # yfinance not installed
            raise unittest.SkipTest(f"pip install -r requirements.txt ({e})")
        cls.yp = yahoo_prices

    def test_yahoo_symbol(self):
        self.assertEqual(self.yp.yahoo_symbol("BRK.B"), "BRK-B")
        self.assertEqual(self.yp.yahoo_symbol("BRK B"), "BRK-B")
        self.assertIsNone(self.yp.yahoo_symbol("ABC WI"))      # when-issued line
        self.assertIsNone(self.yp.yahoo_symbol("1234567"))     # internal id

    def test_changed_ignores_jitter(self):
        self.assertFalse(self.yp.changed(100.0, 100.0000001))
        self.assertTrue(self.yp.changed(100.0, 100.01))
        self.assertTrue(self.yp.changed(None, 1.0))
        self.assertFalse(self.yp.changed(None, None))

    def test_match_stats_split_unadjusts(self):
        # Yahoo close is split-adjusted for a 2:1 split on 01-03; IVV reports the raw price.
        prices = [{"d": "2024-01-02", "c": 50.0}, {"d": "2024-01-03", "c": 51.0}]
        actions = [{"d": "2024-01-03", "t": "split", "v": 2.0}]
        ivv = {"2024-01-02": 100.0, "2024-01-03": 51.0}
        st = self.yp.match_stats(prices, actions, ivv, set(ivv))
        self.assertEqual(st["basis"], "split_unadjusted_close")
        self.assertEqual(st["pct"], 100.0)

    def test_repair_ohlc(self):
        # UA 2021-05-05 as Yahoo sent it: low above the open
        row = {"d": "2021-05-05", "o": 20.870001, "h": 21.825001, "l": 21.0, "c": 21.129999}
        fixes = self.yp.repair_ohlc(row)
        self.assertEqual(row["l"], 20.870001)
        self.assertEqual(row["h"], 21.825001)
        self.assertEqual([(f["field"], f["vendor_value"]) for f in fixes], [("low", 21.0)])
        self.assertEqual(self.yp.repair_ohlc(row), [])            # idempotent

    def test_repair_ohlc_leaves_good_bars(self):
        row = {"d": "2024-01-02", "o": 10.0, "h": 11.0, "l": 9.0, "c": 10.5}
        self.assertEqual(self.yp.repair_ohlc(row), [])
        self.assertEqual((row["h"], row["l"]), (11.0, 9.0))

    def test_diff_rows(self):
        old = [{"trade_date": d, "open": 10.0, "high": 11.0, "low": 9.0, "close": 10.0, "adj_close": 9.0, "volume": 100}
               for d in ("2026-01-02", "2026-01-05", "2026-01-06", "2026-12-10")]
        new = [{"d": "2026-01-02", "o": 10.0, "h": 11.0, "l": 9.0, "c": 10.0, "a": 9.0000001, "v": 100},  # jitter only
               {"d": "2026-01-05", "o": 10.0, "h": 11.0, "l": 8.5, "c": 10.0, "a": 9.0, "v": 100},        # historical OHLC
               {"d": "2026-12-10", "o": 10.0, "h": 11.0, "l": 9.0, "c": 10.0, "a": 8.9, "v": 100},        # recent adj move
               {"d": "2026-12-11", "o": 10.0, "h": 11.0, "l": 9.0, "c": 10.0, "a": 9.0, "v": 100}]        # new bar
        r = self.yp.diff_rows(old, new, True, dt.date(2026, 12, 14))
        self.assertEqual((r["inserted"], r["updated"], r["deleted"]), (1, 2, 1))   # 01-06 dropped by Yahoo
        self.assertEqual((r["hist_ohlcv_changed"], r["hist_adj_only_changed"]), (2, 0))
        self.assertEqual([x["d"] for x in r["sample"]], ["2026-01-05", "2026-01-06"])
        self.assertEqual(r["sample"][0]["old"]["l"], 9.0)
        r = self.yp.diff_rows(old, new, False, dt.date(2026, 12, 14))
        self.assertEqual(r["deleted"], 0)
        self.assertIsNone(self.yp.diff_rows(old[:1], new[:1], True, dt.date(2026, 12, 14))["sample"])


class FuturesCalendar(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import sp500_futures
        except ImportError as e:
            raise unittest.SkipTest(f"pip install -r requirements.txt ({e})")
        cls.f = sp500_futures

    def test_third_friday(self):
        self.assertEqual(self.f.final_settlement(2024, 3), dt.date(2024, 3, 15))
        self.assertEqual(self.f.final_settlement(2025, 12), dt.date(2025, 12, 19))

    def test_holiday_friday_moves_back(self):
        self.assertEqual(self.f.final_settlement(2026, 6), dt.date(2026, 6, 18))   # Juneteenth

    def test_easter(self):
        for y, d in [(2019, (4, 21)), (2024, (3, 31)), (2026, (4, 5)), (2027, (3, 28)), (2038, (4, 25))]:
            self.assertEqual(self.f.easter(y), dt.date(y, *d))

    def test_holiday_rules(self):
        self.assertTrue(self.f.exchange_holiday(dt.date(2008, 3, 21)))    # Good Friday
        self.assertTrue(self.f.exchange_holiday(dt.date(2027, 6, 18)))    # Juneteenth Sat -> Fri
        self.assertTrue(self.f.exchange_holiday(dt.date(2033, 6, 20)))    # Juneteenth Sun -> Mon
        self.assertFalse(self.f.exchange_holiday(dt.date(2021, 6, 18)))   # before NYSE observed it
        self.assertFalse(self.f.exchange_holiday(dt.date(2025, 6, 20)))

    def test_settlement_on_holiday_moves_back(self):
        self.assertEqual(self.f.final_settlement(2008, 3), dt.date(2008, 3, 20))   # Good Friday
        self.assertEqual(self.f.final_settlement(2027, 6), dt.date(2027, 6, 17))   # audit 2026-12-13
        self.assertEqual(self.f.final_settlement(2032, 6), dt.date(2032, 6, 17))
        self.assertEqual(self.f.final_settlement(2033, 6), dt.date(2033, 6, 17))   # holiday is Monday

    def test_settlements_are_business_days(self):
        for c in self.f.es_contracts(2000, 2060):
            d = dt.date.fromisoformat(c["final_settlement"])
            self.assertLess(d.weekday(), 5, c)
            self.assertFalse(self.f.exchange_holiday(d), c)
            self.assertIn(d.day, range(14, 22), c)

    def test_observed_roll_dates(self):
        # Yahoo ES=F switched contract the session after these dates (basis jump checked 2019-2026)
        for y, m, d in [(2019, 3, 15), (2020, 3, 20), (2022, 6, 17), (2024, 12, 20), (2026, 9, 18)]:
            self.assertEqual(self.f.final_settlement(y, m), dt.date(y, m, d))

    def test_same_ignores_float_noise_only(self):
        self.assertTrue(self.f.same({"v": 4.21, "d": "2024-01-02"}, {"v": 4.21 + 1e-12, "d": "2024-01-02"}))
        self.assertFalse(self.f.same({"v": 4.21}, {"v": 4.22}))
        self.assertFalse(self.f.same(None, {"v": 1.0}))
        self.assertFalse(self.f.same({"d": "2027-06-18"}, {"d": "2027-06-17"}))

    def test_upsert_changed_sends_only_changes(self):
        sent = []
        orig = self.f.call
        self.f.call = lambda s, m, path, **kw: sent.append(kw["json"])
        try:
            rows = [{"k": 1, "v": 1.0}, {"k": 2, "v": 2.0}, {"k": 3, "v": 3.0}]
            n = self.f.upsert_changed(None, "t", rows, [{"k": 1, "v": 1.0}, {"k": 2, "v": 2.5}, None], False)
            self.assertEqual(n, 2)
            self.assertEqual(sent, [[{"k": 2, "v": 2.0}, {"k": 3, "v": 3.0}]])
            sent.clear()
            self.assertEqual(self.f.upsert_changed(None, "t", rows[:1], [rows[0]], False), 0)
            self.assertEqual(sent, [])                         # unchanged re-run sends nothing
        finally:
            self.f.call = orig

    def test_every_paged_read_is_ordered(self):
        """Range paging without a total order can skip or repeat rows; get_all refuses it.
        Run the whole loader (dry run) against fakes so every read goes through get_all."""
        import yahoo_prices
        f = self.f
        reads = []

        class Resp:
            def __init__(self, rows): self._rows = rows
            def json(self): return self._rows

        def fake_call(s, method, path, params=None, **kw):
            if method == "GET":
                reads.append((path, dict(params or {})))
                return Resp([{"series_id": 1}] if path.endswith("/price_series") else [])
            return Resp(None)

        bar = {"d": "2024-01-02", "o": 1.0, "h": 1.0, "l": 1.0, "c": 1.0, "a": 1.0, "v": 1}
        saved = (f.call, yahoo_prices.call, f.fetch, f.session, sys.argv)
        f.call = yahoo_prices.call = fake_call
        f.fetch = lambda sym, start, end: ({"currency": "USD", "exchange": "X"}, [bar],
                                           [{"d": "2024-01-02", "t": "dividend", "v": 0.5}])
        f.session = lambda: None
        sys.argv = ["sp500_futures.py", "--check-idempotent", "--end", "2024-06-01"]
        try:
            f.main()                                  # raises ValueError on an unordered read
        finally:
            f.call, yahoo_prices.call, f.fetch, f.session, sys.argv = saved
        self.assertGreater(len(reads), 5)
        for path, params in reads:
            self.assertIn("order", params, path)

    def test_contract_codes(self):
        cs = self.f.es_contracts(2026, 2026)
        self.assertEqual([c["contract_code"] for c in cs], ["ESH26", "ESM26", "ESU26", "ESZ26"])
        self.assertEqual(cs[-1]["yahoo_symbol"], "ESZ26.CME")


class SecHelpers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import sec_edgar
        except ImportError as e:
            raise unittest.SkipTest(f"pip install -r requirements.txt ({e})")
        cls.s = sec_edgar

    def test_words_drop_suffixes(self):
        self.assertEqual(self.s.words("Apple Inc."), {"APPLE"})
        self.assertEqual(self.s.words(None), set())

    def test_norm_ticker(self):
        self.assertEqual(self.s.norm_ticker(" brk.b "), "BRK-B")


if __name__ == "__main__":
    unittest.main()
