#!/bin/bash
# Forced SSH command for a dedicated key. Run as an account with read-only backup access.
set -euo pipefail
cd /opt/atlas/cedar/cloud/private/backups
export LC_ALL=C
shopt -s nullglob
files=([0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].sqlite)
(( ${#files[@]} > 0 )) || exit 1
file=${files[${#files[@]}-1]}
[[ -f "$file" && ! -L "$file" && $(stat -c %s "$file") -le 67108864 ]] || exit 1
case "${1:-}" in
  latest) echo "$file" ;;
  "fetch $file") exec gzip -1c -- "$file" ;;
  *) exit 1 ;;
esac
