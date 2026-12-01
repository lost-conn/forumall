#!/usr/bin/env bash
#
# Forumall backup — snapshot a provider's entire state into a single tarball.
#
# A Forumall provider's whole state is two things under DATA_DIR:
#   1. the SQLite database file (forumall.sqlite)  — users, groups, messages, …
#   2. the media/ directory                         — uploaded attachments
# There is no other state (the provider signing key lives inside the DB). Back up
# those two and you can restore the provider anywhere.
#
# The server removes uploads nothing uses any more, so a file can vanish while it
# is being copied. Media is therefore copied before the database snapshot, and
# completed and checked against it afterwards: the archive has the whole file
# of every upload in its database, and no other.
#
# The DB runs in WAL mode, so it is unsafe to just `cp` the file while the server
# is running (you'd miss data sitting in the -wal file, or capture a torn page).
# This script instead asks SQLite for a *consistent hot copy* via `VACUUM INTO`,
# which is safe to run against a live database, then archives that copy together
# with the media dir. The server can stay up the whole time.
#
# Usage:
#   scripts/backup.sh [DATA_DIR] [OUT_DIR]
#
#   DATA_DIR  directory holding forumall.sqlite + media/  (default: ./data,
#             or $DATA_DIR if set).
#   OUT_DIR   where to write the backup tarball           (default: ./backups).
#
# Docker (named volume) usage — run a throwaway container that mounts the volume
# and this scripts dir, then invoke the script with DATA_DIR=/data:
#
#   docker compose run --rm --no-deps \
#     -v "$PWD/scripts:/scripts" -v "$PWD/backups:/backups" \
#     app bash /scripts/backup.sh /data /backups
#
# Output: $OUT_DIR/forumall-backup-YYYYmmdd-HHMMSS.tar.gz
set -euo pipefail

DATA_DIR="${1:-${DATA_DIR:-./data}}"
OUT_DIR="${2:-./backups}"

DB_PATH="${DB_PATH:-$DATA_DIR/forumall.sqlite}"
MEDIA_DIR="${MEDIA_DIR:-$DATA_DIR/media}"

if [[ ! -f "$DB_PATH" ]]; then
  echo "backup: no database at '$DB_PATH' (is DATA_DIR correct?)" >&2
  exit 1
fi

# Pick a sqlite CLI: prefer the system `sqlite3`, else fall back to Bun's bundled
# SQLite via `bun:sqlite` so the script works inside the app image (no sqlite3).
hot_copy() {
  local src="$1" dest="$2"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$src" "VACUUM INTO '$dest';"
  elif command -v bun >/dev/null 2>&1; then
    bun --eval "
      const { Database } = require('bun:sqlite');
      const db = new Database(process.argv[1], { readonly: true });
      db.exec(\"VACUUM INTO '\" + process.argv[2].replace(/'/g, \"''\") + \"'\");
      db.close();
    " "$src" "$dest"
  else
    echo "backup: need either 'sqlite3' or 'bun' on PATH to make a consistent copy" >&2
    exit 1
  fi
}

# The uploads in the (already private) database copy $1: "id size" per line.
uploads() {
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$1" "SELECT id || ' ' || size FROM media;"
  else
    bun --eval "
      const { Database } = require('bun:sqlite');
      const db = new Database(process.argv[1], { readonly: true });
      for (const { id, size } of db.query('SELECT id, size FROM media').iterate())
        console.log(id + ' ' + size);
    " "$1"
  fi
}

# Copy the media dir. A file removed meanwhile is fine; any other error is not.
copy_media() {
  local errors
  if ! errors="$(LC_ALL=C cp -a "$MEDIA_DIR/." "$STAGE/media/" 2>&1)" &&
    grep -v 'No such file or directory$' <<<"$errors" >&2; then
    echo "backup: copying media failed" >&2
    exit 1
  fi
}

# Whether file $1 exists and has $2 bytes.
has_size() {
  [[ -f "$1" ]] && (($(wc -c <"$1") == $2))
}

# Make the staged media exactly the files of the uploads in the staged database:
# fetch those stored since the first copy, fetch again those it caught while they
# were being written (an upload in the database is written completely), and drop
# those removed before the snapshot.
complete_media() {
  local id size file lost=0 wrong=0
  local -A wanted=()
  while read -r id size; do
    wanted[$id]=1
    has_size "$STAGE/media/$id" "$size" && continue
    if ! cp -a "$MEDIA_DIR/$id" "$STAGE/media/$id" 2>/dev/null; then
      if [[ -e "$MEDIA_DIR/$id" ]]; then
        echo "backup: could not copy media file '$id'" >&2
        exit 1
      fi
      rm -f "$STAGE/media/$id"
      lost=$((lost + 1))
    elif ! has_size "$STAGE/media/$id" "$size"; then
      wrong=$((wrong + 1))
      echo "backup: media file '$id' does not have the $size bytes its upload had" >&2
    fi
  done <"$STAGE/uploads"
  for file in "$STAGE"/media/*; do
    id="${file##*/}"
    [[ -e "$file" && -z "${wanted[$id]:-}" ]] && rm -rf "$file"
  done
  if ((lost > 0)); then
    echo "backup: warning: $lost upload(s) have no file (missing or removed during the backup)" >&2
  fi
  if ((wrong > 0)); then
    echo "backup: warning: $wrong upload(s) are archived with a file of the wrong size" >&2
  fi
}

mkdir -p "$OUT_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/media"
if [[ -d "$MEDIA_DIR" ]]; then
  echo "backup: copying media…"
  copy_media
else
  echo "backup: no media dir at '$MEDIA_DIR' (none uploaded yet) — skipping"
fi

echo "backup: snapshotting database (consistent hot copy via VACUUM INTO)…"
hot_copy "$DB_PATH" "$STAGE/forumall.sqlite"

uploads "$STAGE/forumall.sqlite" >"$STAGE/uploads"
complete_media

ARCHIVE="$OUT_DIR/forumall-backup-$STAMP.tar.gz"
tar -czf "$ARCHIVE" -C "$STAGE" forumall.sqlite media

echo "backup: wrote $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"
