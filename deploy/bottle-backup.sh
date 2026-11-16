#!/bin/sh
# Private metadata backup. The SQLite reader never runs sea startup or copies paper text.
set -eu
DATA=${BOTTLE_DATA_FILE:-/srv/bottle/data/bottle.sqlite}
DIR=${BOTTLE_BACKUP_DIR:-/srv/bottle/backups}
KEEP_DAYS=${BOTTLE_BACKUP_DAYS:-30}
NODE=${BOTTLE_NODE:-/usr/local/bin/node}
CLI=${BOTTLE_STORAGE_CLI:-/srv/bottle/app/server/storage-cli.ts}
if [ ! -f "$DATA" ]; then
  echo "Missing database; no empty backup created" >&2
  exit 1
fi
mkdir -p "$DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$DIR/bottle-$STAMP.json"
"$NODE" --experimental-strip-types "$CLI" backup --from "$DATA" --to "$OUT"
# Only this job's top-level backups belong to its retention policy. Private
# migration/recovery subdirectories may be root-owned and have separate lifetimes.
find "$DIR" -maxdepth 1 -name 'bottle-*.json' -type f -mtime +"$KEEP_DAYS" -delete
echo "Backup complete: $OUT"
