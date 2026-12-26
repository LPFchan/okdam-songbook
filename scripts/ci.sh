#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npm run verify

if grep -rqE 'csv-2026-07-01-|56a5080d79c147c1915776897acaee2f' apps/web/dist; then
  echo "error: sampleSongs mock fixture leaked into apps/web/dist" >&2
  exit 1
fi
