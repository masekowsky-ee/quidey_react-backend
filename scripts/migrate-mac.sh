#!/bin/bash
# Quidey database migrations on a Mac (or any dev machine): the same bookkeeping as migrate.sh
# (table schema_migrations, each file in ONE transaction with its row, the same checksums), written
# for macOS's bash 3.2 and BSD tools. The server keeps using migrate.sh (quidey-migrate).
#
#   scripts/migrate-mac.sh status   # what ran, what is pending (changes nothing)
#   scripts/migrate-mac.sh          # apply everything pending
#
# Connection: DB_NAME, DB_USER, DB_PASSWORD, DB_HOST, DB_PORT from the backend's .env (PG* variables
# already set win).

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MIGRATIONS="$ROOT/migrations"

die() { echo "migrate-mac: $*" >&2; exit 1; }

# only the DB_* lines of .env (sourcing the whole file would run whatever else is in it)
if [ -f "$ROOT/.env" ]; then
    while IFS='=' read -r key value; do
        case "$key" in
            DB_NAME|DB_USER|DB_PASSWORD|DB_HOST|DB_PORT)
                value="${value%$'\r'}"; value="${value%\"}"; value="${value#\"}"
                export "$key=$value" ;;
        esac
    done < "$ROOT/.env"
fi
export PGDATABASE="${PGDATABASE:-${DB_NAME:-quidey}}"
export PGUSER="${PGUSER:-${DB_USER:-}}"
export PGPASSWORD="${PGPASSWORD:-${DB_PASSWORD:-}}"
export PGHOST="${PGHOST:-${DB_HOST:-localhost}}"
export PGPORT="${PGPORT:-${DB_PORT:-5432}}"
command -v psql >/dev/null || die "psql not found"

psql_run() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_query() { psql_run -At -c "$1"; }
# the same sum as migrate.sh's `cat file | sha256sum`
file_sum() { shasum -a 256 < "$MIGRATIONS/$1" | cut -d' ' -f1; }

# --- the migration files: names checked, numbers unique ---------------------------------------

[ -d "$MIGRATIONS" ] || die "no directory $MIGRATIONS"
FILES="$(cd "$MIGRATIONS" && ls -1 | grep '\.sql$' | LC_ALL=C sort || true)"
[ -n "$FILES" ] || die "no .sql files in $MIGRATIONS"
seen=""
for f in $FILES; do
    [[ "$f" =~ ^[0-9]{3}_[a-z0-9_]+\.sql$ ]] || die "bad file name '$f' (expected NNN_lower_case_name.sql)"
    n="${f:0:3}"
    case " $seen " in *" $n "*) die "two migrations with number $n" ;; esac
    seen="$seen $n"
done

# --- what ran -------------------------------------------------------------------------------

psql_run -c "SET client_min_messages = warning; CREATE TABLE IF NOT EXISTS public.schema_migrations (
    filename   text PRIMARY KEY,
    checksum   text NOT NULL,
    applied_at timestamp with time zone NOT NULL DEFAULT now(),
    baseline   boolean NOT NULL DEFAULT false
);" >/dev/null

APPLIED="$(psql_query "SELECT filename || '|' || checksum FROM public.schema_migrations" | tr -d '\r')"
applied_sum() { printf '%s\n' "$APPLIED" | awk -F'|' -v f="$1" '$1 == f { print $2 }'; }

PENDING=""
for f in $FILES; do
    [ -n "$(applied_sum "$f")" ] || PENDING="$PENDING $f"
done

warn_changed() {
    local f sum
    for f in $FILES; do
        sum="$(applied_sum "$f")"
        if [ -n "$sum" ] && [ "$sum" != "$(file_sum "$f")" ]; then
            echo "warning: $f was changed after it was applied (it will NOT run again)" >&2
        fi
    done
    printf '%s\n' "$APPLIED" | cut -d'|' -f1 | while read -r f; do
        [ -z "$f" ] || [ -f "$MIGRATIONS/$f" ] || echo "warning: $f is recorded as applied but the file no longer exists (renamed?)" >&2
    done
}

count() { set -- $1; echo $#; }

# --- commands -------------------------------------------------------------------------------

case "${1:-up}" in
status)
    warn_changed
    for f in $FILES; do
        if [ -n "$(applied_sum "$f")" ]; then echo "  applied  $f"; else echo "  PENDING  $f"; fi
    done
    echo "$(count "$PENDING") pending ($PGDATABASE)"
    ;;
up)
    warn_changed
    if [ -z "$PENDING" ]; then echo "database $PGDATABASE is up to date"; exit 0; fi
    # a database with tables but no history would get every migration replayed: like migrate.sh,
    # leave that decision to `quidey-migrate baseline NNN`
    if [ -z "$APPLIED" ] && [ "$(psql_query "SELECT to_regclass('public.users') IS NOT NULL")" = "t" ]; then
        die "$PGDATABASE already has tables but no migration history; record what it has first (migrate.sh baseline)"
    fi
    for f in $PENDING; do
        echo ">> $f"
        if ! { cat "$MIGRATIONS/$f"; printf "\n\nINSERT INTO public.schema_migrations (filename, checksum) VALUES ('%s', '%s');\n" "$f" "$(file_sum "$f")"; } \
                | psql_run -1; then
            die "$f FAILED, nothing of it was applied; fix it and run again"
        fi
    done
    echo "applied $(count "$PENDING") migration(s) to $PGDATABASE"
    ;;
*)
    die "unknown command '$1' (use: status | up)"
    ;;
esac
