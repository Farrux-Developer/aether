#!/bin/sh
# Connection is supplied via libpq environment / service file.
set -eu
umask 077
: "${PGDATABASE:?Specify the source PGDATABASE}"
: "${1:?Specify a new backup directory on encrypted storage}"
mkdir -- "$1"
pg_dump --no-password --format=custom --schema=aether --file="$1/aether.dump"
pg_restore --list "$1/aether.dump" >/dev/null
(cd "$1" && sha256sum aether.dump > SHA256SUMS)
