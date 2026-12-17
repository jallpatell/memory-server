#!/usr/bin/env bash
set -euo pipefail

# Rehearsed PostgreSQL physical basebackup + WAL PITR drill (D5).
# Verifies RPO <= 5 minutes (300s) and RTO <= 1 hour (3600s) on an isolated
# ephemeral Postgres cluster — never touches port 5432/8788 or database `memory`.

RPO_MAX_SECONDS=300
RTO_MAX_SECONDS=3600

PG_BIN_DIR="${PG_BIN_DIR:-}"
if [[ -z "$PG_BIN_DIR" ]]; then
  if [[ -x "/Applications/Postgres.app/Contents/Versions/latest/bin/initdb" ]]; then
    PG_BIN_DIR="/Applications/Postgres.app/Contents/Versions/latest/bin"
  else
    PG_BIN_DIR="$(dirname "$(command -v initdb)")"
  fi
fi

for bin in initdb pg_ctl pg_basebackup psql; do
  if [[ ! -x "$PG_BIN_DIR/$bin" ]]; then
    echo "ERROR: required Postgres binary '$bin' not found in $PG_BIN_DIR" >&2
    exit 1
  fi
done

DRILL_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/memory-pitr-drill.XXXXXX")"
PRIMARY_DATA="$DRILL_ROOT/primary"
RESTORE_DATA="$DRILL_ROOT/restore"
BASEBACKUP_DIR="$DRILL_ROOT/basebackup"
WAL_ARCHIVE="$DRILL_ROOT/wal_archive"
SOCK_DIR="$DRILL_ROOT/sock"
DRILL_PORT="${DRILL_PORT:-55439}"
DRILL_HOST="$SOCK_DIR"

cleanup() {
  set +e
  if [[ -f "$RESTORE_DATA/postmaster.pid" ]]; then
    "$PG_BIN_DIR/pg_ctl" -D "$RESTORE_DATA" -m immediate stop >/dev/null 2>&1 || true
  fi
  if [[ -f "$PRIMARY_DATA/postmaster.pid" ]]; then
    "$PG_BIN_DIR/pg_ctl" -D "$PRIMARY_DATA" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$DRILL_ROOT"
}
trap cleanup EXIT

mkdir -p "$PRIMARY_DATA" "$WAL_ARCHIVE" "$BASEBACKUP_DIR" "$SOCK_DIR"

echo "[1/6] Initializing isolated primary cluster in $DRILL_ROOT (socket $SOCK_DIR, port $DRILL_PORT)..."
"$PG_BIN_DIR/initdb" -D "$PRIMARY_DATA" -U postgres --auth=trust -E UTF8 >/dev/null

cat >> "$PRIMARY_DATA/postgresql.conf" <<EOF
listen_addresses = ''
unix_socket_directories = '$SOCK_DIR'
port = $DRILL_PORT
wal_level = replica
archive_mode = on
archive_command = 'test ! -f $WAL_ARCHIVE/%f && cp %p $WAL_ARCHIVE/%f'
archive_timeout = 60
max_wal_senders = 4
logging_collector = off
EOF

"$PG_BIN_DIR/pg_ctl" -D "$PRIMARY_DATA" -l "$DRILL_ROOT/primary.log" -w start >/dev/null

"$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE DATABASE memory_drill;
\c memory_drill
CREATE TABLE drill_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO drill_memories (key, text) VALUES ('baseline-1', 'pre-backup baseline fact');
SQL

echo "[2/6] Taking physical base backup with pg_basebackup..."
"$PG_BIN_DIR/pg_basebackup" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres \
  -D "$BASEBACKUP_DIR" -X stream -c fast >/dev/null

echo "[3/6] Writing post-backup valid memory & capturing PITR target timestamp..."
"$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
INSERT INTO drill_memories (key, text) VALUES ('post-backup-good', 'must survive PITR restore');
SQL

LAST_GOOD_EPOCH="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT EXTRACT(EPOCH FROM clock_timestamp())::bigint")"
RECOVERY_TARGET_TIME="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US UTC')")"

# Sleep 1s so the accidental drop sits cleanly after recovery_target_time, then switch WAL to archive it.
sleep 1
echo "[4/6] Simulating accidental DROP TABLE and forcing WAL archive..."
"$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
DROP TABLE drill_memories;
SELECT pg_switch_wal();
SQL
sleep 1

"$PG_BIN_DIR/pg_ctl" -D "$PRIMARY_DATA" -m fast -w stop >/dev/null

echo "[5/6] Restoring base backup + replaying WAL up to $RECOVERY_TARGET_TIME..."
RESTORE_START_EPOCH="$(date +%s)"
cp -a "$BASEBACKUP_DIR" "$RESTORE_DATA"
chmod 700 "$RESTORE_DATA"

cat >> "$RESTORE_DATA/postgresql.conf" <<EOF
listen_addresses = ''
unix_socket_directories = '$SOCK_DIR'
port = $DRILL_PORT
restore_command = 'cp $WAL_ARCHIVE/%f %p'
recovery_target_time = '$RECOVERY_TARGET_TIME'
recovery_target_inclusive = true
recovery_target_action = 'promote'
EOF
touch "$RESTORE_DATA/recovery.signal"

"$PG_BIN_DIR/pg_ctl" -D "$RESTORE_DATA" -l "$DRILL_ROOT/restore.log" -w start >/dev/null

# Wait until promotion completes
for _ in $(seq 1 30); do
  IN_REC="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT pg_is_in_recovery()" 2>/dev/null || echo "t")"
  if [[ "$IN_REC" == "f" ]]; then
    break
  fi
  sleep 0.2
done

RESTORE_END_EPOCH="$(date +%s)"
RTO_SECONDS=$((RESTORE_END_EPOCH - RESTORE_START_EPOCH))

echo "[6/6] Verifying recovered data & checking RPO/RTO gates..."
ROW_COUNT="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT count(*) FROM drill_memories")"
HAS_POST_BACKUP="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT count(*) FROM drill_memories WHERE key = 'post-backup-good'")"
LATEST_TS_EPOCH="$("$PG_BIN_DIR/psql" -h "$DRILL_HOST" -p "$DRILL_PORT" -U postgres -d memory_drill -tAc "SELECT COALESCE(EXTRACT(EPOCH FROM max(created_at))::bigint, 0) FROM drill_memories")"

RPO_SECONDS=$((LAST_GOOD_EPOCH - LATEST_TS_EPOCH))
if (( RPO_SECONDS < 0 )); then
  RPO_SECONDS=0
fi

if [[ "$ROW_COUNT" != "2" || "$HAS_POST_BACKUP" != "1" ]]; then
  echo "FAIL: expected 2 rows including 'post-backup-good', got count=$ROW_COUNT, post_backup=$HAS_POST_BACKUP" >&2
  exit 1
fi

if (( RPO_SECONDS > RPO_MAX_SECONDS )); then
  echo "FAIL: RPO ${RPO_SECONDS}s exceeds ${RPO_MAX_SECONDS}s target" >&2
  exit 1
fi

if (( RTO_SECONDS > RTO_MAX_SECONDS )); then
  echo "FAIL: RTO ${RTO_SECONDS}s exceeds ${RTO_MAX_SECONDS}s target" >&2
  exit 1
fi

echo "PASS: PITR restore verified (rows=$ROW_COUNT, RPO=${RPO_SECONDS}s <= ${RPO_MAX_SECONDS}s, RTO=${RTO_SECONDS}s <= ${RTO_MAX_SECONDS}s)"
