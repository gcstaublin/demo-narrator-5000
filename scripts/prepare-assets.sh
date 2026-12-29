#!/usr/bin/env bash
# Converts a demo's raw Playwright recording (webm) to mp4 and stages all its
# assets in <demo folder>/public/, which scripts/render.sh hands to Remotion
# as its public folder, so remotion/src/Composition.tsx can reference them
# via staticFile(). Also writes <demo folder>/render-props.json: timing.json
# plus what was staged, passed to the composition as its props.
#
# Called by scripts/render.sh with the demo's folder and step list, e.g.
# output/my-demo steps/my-demo.json.
set -euo pipefail

DEMO_DIR="$1"
STEP_FILE="$2"
PUBLIC="$DEMO_DIR/public"
# For the inline node scripts below. Reading paths from the environment
# keeps file names with quotes or spaces from breaking the JavaScript.
export TIMING="$DEMO_DIR/timing.json"
export RENDER_PROPS="$DEMO_DIR/render-props.json"
export NARRATION_DIR="$PUBLIC/narration"

for needed in "$TIMING" "$DEMO_DIR/raw-capture.webm"; do
  if [ ! -f "$needed" ]; then
    echo "$needed not found — run npm run tts and npm run capture for this" \
         "step list before rendering it." >&2
    exit 1
  fi
done

# If timing.json is newer than raw-capture.webm, `npm run tts` ran again (a
# narration edit) after the last `npm run capture` — the recorded footage was
# paced to the *previous* timing, so rendering it now would pair mismatched
# audio/video. Refuse rather than produce a desynced video; run capture again
# first. (Nothing here may write to timing.json, or a second render of the
# same footage would be refused too.)
if [ "$TIMING" -nt "$DEMO_DIR/raw-capture.webm" ]; then
  echo "$TIMING is newer than $DEMO_DIR/raw-capture.webm — narration" \
       "was regenerated after the last capture. Run npm run capture again" \
       "before rendering, so footage pacing matches the current narration." >&2
  exit 1
fi

mkdir -p "$PUBLIC"

# Leaves out what was recorded before capture.ts's time zero (see
# scripts/sync-mark.ts). Older recordings don't say, so nothing is cut.
FOOTAGE_START=$(node -e "
  const t = JSON.parse(require('fs').readFileSync(process.env.TIMING, 'utf-8'));
  process.stdout.write(String(t.footageStartSec ?? 0));
")
ffmpeg -y -i "$DEMO_DIR/raw-capture.webm" -ss "$FOOTAGE_START" -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$PUBLIC/raw-capture.mp4"

# One narration clip per step, each placed at its own time by Composition.tsx.
# (Joining them into a single track adds a little MP3 padding per join, which
# adds up to audible drift over a long demo.) Cleared first so clips from
# steps that have since been removed don't linger.
rm -rf "$NARRATION_DIR"
mkdir -p "$NARRATION_DIR"
node -e "
  const fs = require('fs');
  const path = require('path');
  const t = JSON.parse(fs.readFileSync(process.env.TIMING, 'utf-8'));
  for (const s of t.steps) {
    if (s.audioFile) fs.copyFileSync(s.audioFile, path.join(process.env.NARRATION_DIR, path.basename(s.audioFile)));
  }
"

# A step list's meta.musicPath (resolved by tts.ts into timing.json) has
# three distinct states, not two — the key can be absent, explicitly null,
# or an explicit path, and those mean different things:
#   - key absent           -> auto-detect a track in assets/
#   - musicPath: null      -> explicitly no music for this demo, don't
#                              auto-detect either (assets/ may still have
#                              tracks meant for *other* demos)
#   - musicPath: "<path>"  -> use that exact file
MUSIC_MODE="auto"
MUSIC_PATH=""
RESULT=$(node -e "
  const t = JSON.parse(require('fs').readFileSync(process.env.TIMING, 'utf-8'));
  if (!('musicPath' in t)) process.stdout.write('auto');
  else if (!t.musicPath) process.stdout.write('none');
  else process.stdout.write('path:' + t.musicPath);
")
case "$RESULT" in
  auto) MUSIC_MODE="auto" ;;
  none) MUSIC_MODE="none" ;;
  path:*) MUSIC_MODE="explicit"; MUSIC_PATH="${RESULT#path:}" ;;
esac

if [ "$MUSIC_MODE" = "explicit" ] && [ ! -f "$MUSIC_PATH" ]; then
  echo "meta.musicPath (${MUSIC_PATH}) not found — falling back to auto-detection in assets/."
  MUSIC_MODE="auto"
fi

if [ "$MUSIC_MODE" = "none" ]; then
  echo "meta.musicPath is explicitly null — no background music for this demo."
  ffmpeg -y -f lavfi -i anullsrc=r=44100:cl=stereo -t 5 -q:a 9 "$PUBLIC/music-track.mp3"
elif [ "$MUSIC_MODE" = "explicit" ]; then
  echo "Using background music from meta.musicPath: ${MUSIC_PATH}"
  ffmpeg -y -i "$MUSIC_PATH" -c:a libmp3lame -q:a 4 "$PUBLIC/music-track.mp3"
else
  shopt -s nullglob
  music_files=(assets/*.mp3 assets/*.wav assets/*.m4a)
  shopt -u nullglob

  if [ ${#music_files[@]} -gt 0 ]; then
    music_file="${music_files[0]}"
    if [ ${#music_files[@]} -gt 1 ]; then
      echo "Multiple audio files found in assets/ — using ${music_file}, ignoring the rest. Set meta.musicPath in the step list to choose explicitly, or set it to null for no music."
    fi
    ffmpeg -y -i "$music_file" -c:a libmp3lame -q:a 4 "$PUBLIC/music-track.mp3"
  else
    echo "No background music found in assets/ — generating silence as a placeholder."
    ffmpeg -y -f lavfi -i anullsrc=r=44100:cl=stereo -t 5 -q:a 9 "$PUBLIC/music-track.mp3"
  fi
fi

# How loud to play it, from meta.musicVolume and how loud it and the narration are.
MUSIC_GAIN=$(tsx scripts/music-volume.ts "$STEP_FILE" "$TIMING" "$PUBLIC/music-track.mp3")

# The camera zoom, from meta.zoom and any step's own zoom.
ZOOM=$(tsx scripts/zoom-settings.ts "$STEP_FILE" "$TIMING" "$PUBLIC/raw-capture.mp4")

# meta.background (resolved by tts.ts into timing.json) is a single string
# with three meanings, mirroring meta.musicPath's resolution above:
#   - key absent, or set but not an existing file -> treated as a CSS value
#     (or the composition's own default) by Composition.tsx directly; no
#     staging needed
#   - set to a path that exists on disk -> stage it as an image and flip
#     backgroundImageStaged so Composition.tsx knows to render it
# Composition.tsx can't do this file-existence check itself — it renders
# inside headless Chromium, not Node — so the decision is made once, here,
# and passed on in render-props.json.
BACKGROUND_IMAGE_STAGED="false"
BG_PATH=$(node -e "
  const fs = require('fs');
  const t = JSON.parse(fs.readFileSync(process.env.TIMING, 'utf-8'));
  if (t.background && fs.existsSync(t.background)) process.stdout.write(t.background);
")
if [ -n "$BG_PATH" ]; then
  echo "Using background image from meta.background: ${BG_PATH}"
  ffmpeg -y -i "$BG_PATH" "$PUBLIC/background.png"
  BACKGROUND_IMAGE_STAGED="true"
fi

# meta.logoPath (resolved by tts.ts into timing.json), shown on the
# intro/outro title cards. Explicit-path-only, unlike meta.background —
# no CSS-string alternative, so there's nothing to fall back to besides
# "no logo." Same reasoning as meta.background for why staging happens
# here rather than in Composition.tsx: that renders inside headless
# Chromium, not Node, so it can't check file existence itself.
LOGO_STAGED="false"
LOGO_PATH=$(node -e "
  const fs = require('fs');
  const t = JSON.parse(fs.readFileSync(process.env.TIMING, 'utf-8'));
  if (t.logoPath && fs.existsSync(t.logoPath)) process.stdout.write(t.logoPath);
")
if [ -n "$LOGO_PATH" ]; then
  echo "Using logo from meta.logoPath: ${LOGO_PATH}"
  ffmpeg -y -i "$LOGO_PATH" "$PUBLIC/logo.png"
  LOGO_STAGED="true"
fi

node -e "
  const fs = require('fs');
  const t = JSON.parse(fs.readFileSync(process.env.TIMING, 'utf-8'));
  t.backgroundImageStaged = ${BACKGROUND_IMAGE_STAGED};
  t.logoStaged = ${LOGO_STAGED};
  t.musicGain = ${MUSIC_GAIN};
  const zoom = ${ZOOM};
  t.zoom = zoom.level;
  for (const s of t.steps) {
    if (zoom.skip.includes(s.id)) s.zoom = false;
    s.newViewSec = zoom.newViews[s.id];
  }
  fs.writeFileSync(process.env.RENDER_PROPS, JSON.stringify(t, null, 2));
"

echo "Assets staged in $PUBLIC/"
