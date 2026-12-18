#!/usr/bin/env bash
# Generate once per installation. Existing keys are never overwritten or printed.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
set -C
for pair in positions:LIVE_POSITIONS_TOKEN count:SQUARE_COUNT_TOKEN gateway:PGPASSWORD; do
  file=".env.${pair%:*}"
  key="${pair#*:}"
  if [ ! -e "$file" ]; then
    token="$(openssl rand -hex 32)"
    printf '%s=%s\n' "$key" "$token" > "$file"
  fi
  [ "$(wc -l < "$file")" -eq 1 ] && grep -Eq "^$key=[a-f0-9]{64}$" "$file" || { echo "Invalid $file" >&2; exit 1; }
done
mkdir -p .env.live-state
chmod 755 .env.live-state
