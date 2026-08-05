#!/usr/bin/env bash
set -euo pipefail

: "${PUBLISHER_SOURCE_DB:?set PUBLISHER_SOURCE_DB}"
: "${PUBLISHER_TARGET_DB:?set PUBLISHER_TARGET_DB}"
: "${PUBLISHER_SOURCE_ID:?set PUBLISHER_SOURCE_ID}"
: "${PUBLISHER_DISPLAY_NAME:?set PUBLISHER_DISPLAY_NAME}"

exec npm run publisher -- \
  --source-db "$PUBLISHER_SOURCE_DB" \
  --target-db "$PUBLISHER_TARGET_DB" \
  --source-id "$PUBLISHER_SOURCE_ID" \
  --display-name "$PUBLISHER_DISPLAY_NAME" \
  --batch-size "${PUBLISHER_BATCH_SIZE:-500}" \
  --interval-seconds "${PUBLISHER_INTERVAL_SECONDS:-600}"
