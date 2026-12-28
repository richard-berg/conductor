#!/bin/bash
set -eu
root=$(dirname -- "$(realpath -- "$0")")
exec node "$root/src/operator-session.ts" "$@"
