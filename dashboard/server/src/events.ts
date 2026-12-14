// Company events: SEC EDGAR filings (view sec_filings_by_security) and news headlines (view news_by_security).
// Pure helpers shared by the server and the in-browser snapshot.

export interface Filing {
  security_id: number; accession_no: string; cik: number; form: string; filed_date: string; accepted_at: string | null;
  report_date: string | null; items: string[] | null; primary_doc: string | null; session_date: string | null;
}
export interface Headline {
  security_id: number; article_id: number; published_at: string; headline: string; url: string | null; publisher: string | null; n_symbols: number | null; session_date: string | null;
}

/** 8-K item codes (SEC Form 8-K General Instructions). */
export const ITEMS: Record<string, string> = {
  '1.01': 'Material agreement', '1.02': 'Agreement terminated', '1.03': 'Bankruptcy', '1.04': 'Mine safety', '1.05': 'Cybersecurity incident',
  '2.01': 'Acquisition or disposal completed', '2.02': 'Results of operations', '2.03': 'New debt obligation', '2.04': 'Debt acceleration',
  '2.05': 'Exit or restructuring costs', '2.06': 'Impairment', '3.01': 'Delisting notice', '3.02': 'Unregistered equity sale',
  '3.03': 'Shareholder rights modified', '4.01': 'Auditor change', '4.02': 'Non-reliance on financials', '5.01': 'Change in control',
  '5.02': 'Director or officer change', '5.03': 'Bylaws or fiscal year change', '5.04': 'Benefit plan trading suspension', '5.05': 'Code of ethics change',
  '5.06': 'Shell company status change', '5.07': 'Shareholder vote', '5.08': 'Director nominations', '6.01': 'ABS information',
  '7.01': 'Regulation FD disclosure', '8.01': 'Other events', '9.01': 'Financial statements and exhibits',
};

/** Event classes, in display order. 9.01 (exhibits) never decides the class. */
export const KINDS = ['earnings', 'annual', 'quarterly', 'leadership', 'deal', 'capital', 'risk', 'vote', 'disclosure', 'other'] as const;
export type Kind = typeof KINDS[number];
export const KIND_LABEL: Record<Kind, string> = {
  earnings: 'Earnings (8-K 2.02)', annual: 'Annual report (10-K)', quarterly: 'Quarterly report (10-Q)', leadership: 'Leadership change',
  deal: 'M&A / agreements', capital: 'Debt & equity', risk: 'Red flags', vote: 'Shareholder vote', disclosure: 'Reg FD / other', other: 'Other filings',
};

export function classify(f: Pick<Filing, 'form' | 'items'>): Kind {
  const form = f.form.replace('/A', '');
  if (form === '10-K' || form === '20-F' || form === '40-F') return 'annual';
  if (form === '10-Q') return 'quarterly';
  const it = new Set(f.items ?? []);
  if (it.has('2.02')) return 'earnings';
  if (['1.03', '2.04', '2.06', '3.01', '4.01', '4.02', '1.05'].some(x => it.has(x))) return 'risk';
  if (['5.01', '1.01', '1.02', '2.01'].some(x => it.has(x))) return 'deal';
  if (it.has('5.02')) return 'leadership';
  if (['2.03', '3.02', '3.03'].some(x => it.has(x))) return 'capital';
  if (it.has('5.07')) return 'vote';
  if (it.has('7.01') || it.has('8.01')) return 'disclosure';
  return 'other';
}

export function filingTitle(f: Pick<Filing, 'form' | 'items'>): string {
  const items = (f.items ?? []).filter(x => x !== '9.01').map(x => ITEMS[x] ?? `Item ${x}`);
  return items.length ? `${f.form}: ${items.join(', ')}` : f.form === '10-K' ? '10-K annual report' : f.form === '10-Q' ? '10-Q quarterly report' : f.form;
}

export function filingUrl(f: Pick<Filing, 'cik' | 'accession_no' | 'primary_doc'>): string {
  const acc = f.accession_no.replace(/-/g, '');
  return f.primary_doc ? `https://www.sec.gov/Archives/edgar/data/${f.cik}/${acc}/${f.primary_doc}` : `https://www.sec.gov/Archives/edgar/data/${f.cik}/${acc}/`;
}

/** Filings deduplicated per accession number for one company (several share classes can share a CIK). */
export function dedupe<T extends { accession_no: string }>(rows: T[]): T[] {
  const seen = new Set<string>(); return rows.filter(r => (seen.has(r.accession_no) ? false : (seen.add(r.accession_no), true)));
}
