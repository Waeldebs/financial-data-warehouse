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
