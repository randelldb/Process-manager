#!/bin/sh
# Prepares the /data volume with the right owners and modes, then starts the server as `app`.
set -eu

DATA_DIR="${DATA_DIR:-/data}"

mkdir -p "$DATA_DIR/db" "$DATA_DIR/skills" "$DATA_DIR/scripts/global" "$DATA_DIR/memory" "$DATA_DIR/runs"

# Owned by app. db and memory are private; skills and scripts are readable (not writable)
# by agent commands; runs is traversable only (no listing), each workspace is owned by its run.
chown app:app "$DATA_DIR" "$DATA_DIR/db" "$DATA_DIR/memory" "$DATA_DIR/runs"
chmod 0755 "$DATA_DIR"
chmod 0700 "$DATA_DIR/db" "$DATA_DIR/memory"
chmod 0711 "$DATA_DIR/runs"
chown -R app:app "$DATA_DIR/skills" "$DATA_DIR/scripts" "$DATA_DIR/db" "$DATA_DIR/memory"
chmod -R u+rwX,go+rX,go-w "$DATA_DIR/skills" "$DATA_DIR/scripts"

if [ "$(id -u)" = "0" ]; then
  exec setpriv --reuid=app --regid=app --init-groups -- "$@"
fi
exec "$@"
