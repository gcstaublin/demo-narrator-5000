#!/usr/bin/env bash
# Composites one demo's footage, narration and music into
# output/<demo>/final.mp4. Run tts and capture for the same step list first.
#
# Usage:
#   npm run render -- steps/<file>.json [extra `remotion render` flags]
set -euo pipefail

if [ $# -lt 1 ] || [[ "$1" == -* ]]; then
  echo "Usage: npm run render -- steps/<file>.json" >&2
  exit 1
fi

# Must match demoPaths() in scripts/demo-paths.ts.
STEP_FILE="$1"
DEMO_DIR="output/$(basename "$STEP_FILE" .json)"
shift

bash scripts/prepare-assets.sh "$DEMO_DIR" "$STEP_FILE"
remotion render remotion/src/index.ts DemoVideo "$DEMO_DIR/final.mp4" \
  --props="$DEMO_DIR/render-props.json" --public-dir="$DEMO_DIR/public" "$@"
