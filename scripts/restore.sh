#!/bin/sh
set -eu
: "${PGDATABASE:?Specify a new target PGDATABASE}"
: "${1:?Specify backup directory}"
cd "$1"
sha256sum --check SHA256SUMS
# No clean/drop. An existing schema aborts the entire transaction.
pg_restore --no-password --dbname="$PGDATABASE" --no-owner --no-acl --single-transaction --exit-on-error aether.dump
