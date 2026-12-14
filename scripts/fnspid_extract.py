"""Stream an FNSPID news CSV from Hugging Face and keep compact 2019+ headline rows.

FNSPID (Zihan1004/FNSPID, CC BY-NC 4.0: non-commercial use, attribution) ships two CSVs:
  All_external.csv          5.7 GB, mostly Benzinga headlines, ends 2020-06
  nasdaq_exteral_data.csv  23.2 GB, nasdaq.com articles (with text), ends 2023-12
The file is read once over HTTP with byte-range resume (no local copy of the raw CSV) and
written as gzipped TSV: published_at (UTC), symbol, headline, url, publisher.

Usage: python scripts/fnspid_extract.py OUT.tsv.gz All_external.csv 5731397037
"""
import collections, csv, gzip, io, sys, time

import requests

csv.field_size_limit(10**9)
URL = "https://huggingface.co/datasets/Zihan1004/FNSPID/resolve/main/Stock_news/" + sys.argv[2]
SIZE = int(sys.argv[3])

class Resumable(io.RawIOBase):
    def __init__(self): self.pos = 0; self.it = None
    def readable(self): return True
    def _open(self):
        for a in range(8):
            try:
                r = requests.get(URL, headers={"Range": f"bytes={self.pos}-"}, stream=True, timeout=120)
                r.raise_for_status(); self.it = r.iter_content(1 << 20); return
            except Exception as e:
                print("reopen fail", e, flush=True); time.sleep(5 * (a + 1))
        raise RuntimeError("cannot open")
    buf = b""
    def readinto(self, b):
        while not self.buf:
            if self.pos >= SIZE: return 0
            if self.it is None: self._open()
            try:
                self.buf = next(self.it)
            except Exception as e:
                print("resume at", self.pos, type(e).__name__, flush=True); self.it = None
        k = min(len(b), len(self.buf))
        b[:k] = self.buf[:k]; self.buf = self.buf[k:]; self.pos += k
        return k

out = gzip.open(sys.argv[1], "wt", newline="")
w = csv.writer(out, delimiter="\t")
years = collections.Counter(); kept = 0; n = 0
txt = io.TextIOWrapper(io.BufferedReader(Resumable(), 1 << 20), encoding="utf-8", errors="replace", newline="")
rd = csv.reader(txt); hdr = next(rd); o = 1 if hdr[0].startswith("Unnamed") else 0
for row in rd:
    n += 1
    if len(row) < 5 + o: continue
    d = row[o][:19]; years[d[:4]] += 1
    if d[:2] == "20" and d >= "2019-01-01":
        w.writerow([d, row[o+2], row[o+1].replace("\t", " ").replace("\n", " "), row[o+3], row[o+4]]); kept += 1
    if n % 1000000 == 0: print(n, kept, flush=True)
out.close()
print("done", n, kept, sorted(years.items()), flush=True)
