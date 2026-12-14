#!/usr/bin/env bash
# Run the project's checks. Usage: tests/run.sh [unit|checks|idempotency|sql|dashboard|all]   (default: unit)
#   unit       offline Python unit tests (no network, no secrets)
#   checks     unit tests + every data-quality check in the database (needs only the Supabase key)
#   idempotency  checks + re-run the loaders on a sample and assert nothing changed
#   sql        read-only data validation queries against the warehouse (needs DATABASE_URL + psql)
#   dashboard  TypeScript type check + smoke test that loads the warehouse (needs SUPABASE_KEY)
set -euo pipefail
cd "$(dirname "$0")/.."
what="${1:-unit}"

unit() { python3 -m unittest discover -s tests -v; }

sql() {
  : "${DATABASE_URL:?set DATABASE_URL (Supabase > Connect > connection string)}"
  for f in supabase/tests/*.sql; do
    echo "== $f"
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"
  done
  echo "== sp500_futures --check"
  python3 scripts/sp500_futures.py --check
  echo "== sp500_futures --check-idempotent (dry run: a re-run must rewrite nothing settled)"
  python3 scripts/sp500_futures.py --check-idempotent
}

dashboard() {
  (cd dashboard && npm ci && npm run typecheck && NODE_USE_ENV_PROXY=1 npm run smoke)
}

case "$what" in
  unit) unit ;;
  checks) python3 scripts/run_checks.py ;;
  idempotency) python3 scripts/run_checks.py --idempotency ;;
  sql) sql ;;
  dashboard) dashboard ;;
  all) unit; sql; dashboard ;;
  *) echo "usage: $0 [unit|checks|idempotency|sql|dashboard|all]"; exit 2 ;;
esac
