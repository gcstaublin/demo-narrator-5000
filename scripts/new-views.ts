/**
 * Finds the exact moments in a recording when an action brought up a new page,
 * so that the camera can go back to showing all of it on that same frame.
 * capture.ts can't tell: it knows when it clicked, but not when the result
 * was painted and recorded.
 */
import { execFileSync } from "node:child_process";

// Frames are compared at this size, which is plenty to see a page change.
const WIDTH = 160;
const HEIGHT = 100;
// How different a pixel has to be (of 255) to count as changed. Less than
// this is mostly the recording's own compression noise.
const PIXEL_CHANGE = 12;
// How much of the picture has to change in one frame. Real page changes were
// 8% to 40%, and everything else on the same pages under 1%.
const PAGE_CHANGE = 0.03;
// The same if the address didn't change, so that opening a menu isn't enough.
const VIEW_CHANGE = 0.25;
// The recording can show a result slightly before the time noted for its click.
const EARLY_SEC = 0.1;

/** How much of the picture changed (0 to 1) from the frame before, for every frame. */
function changes(footage: string): { fps: number; changed: number[] } {
  const rate = execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", footage,
  ]).toString().trim();
  const [frames, seconds] = rate.split("/").map(Number);
  const raw = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", footage, "-vf", `scale=${WIDTH}:${HEIGHT}:flags=area,format=gray`, "-f", "rawvideo", "-"],
    { maxBuffer: 4e9 }
  );
  const size = WIDTH * HEIGHT;
  const changed = [0];
  for (let start = size; start + size <= raw.length; start += size) {
    let count = 0;
    for (let i = start; i < start + size; i++) if (Math.abs(raw[i] - raw[i - size]) > PIXEL_CHANGE) count++;
    changed.push(count / size);
  }
  return { fps: frames / (seconds || 1), changed };
}

// These only watch the page, so what appears during one was brought up by the
// step before.
const isPassive = (s: any) => s.action === "wait" || s.action === "waitFor";

/** When (seconds into the video, without its intro) each step that led to a new page shows it, by step id. */
export function findNewViews(steps: any[], footage: string): Record<string, number> {
  const { fps, changed } = changes(footage);
  const found: Record<string, number> = {};
  steps.forEach((s, i) => {
    if (isPassive(s)) return;
    const rest = steps.slice(i + 1);
    const passive = rest.slice(0, Math.max(0, rest.findIndex((r) => !isPassive(r))));
    if (rest.every(isPassive)) passive.push(...rest);
    const next = rest[passive.length];

    const isNewPage = s.action === "goto" || [s, ...passive].some((r) => r.pageChanged);
    // The rest move things around without leaving the page.
    if (!isNewPage && s.cursorAction !== "click" && s.cursorAction !== "select") return;
    const startSec = s.action === "goto" ? s.actualStartSec : (s.cursorSec ?? s.actualStartSec) - EARLY_SEC;
    const endSec = !next ? Infinity : actsAt(next, isNewPage);
    const enough = isNewPage ? PAGE_CHANGE : VIEW_CHANGE;
    const frame = changed.findIndex((c, f) => f / fps >= startSec && f / fps < endSec && c >= enough);
    // Remotion shows whichever footage frame is nearest, so this one comes up
    // half a frame before its own time. The extra millisecond settles ties.
    if (frame !== -1) found[s.id] = (frame - 0.5) / fps - 0.001;
  });
  return found;
}

/**
 * When a step first changes anything on screen. Until then a slow page may
 * still be appearing, as the step waits for its target.
 */
function actsAt(s: any, isNewPage: boolean): number {
  // Scrolling to a target can change as much of the picture as a new page.
  if (typeof s.scrollSec === "number") return s.scrollSec;
  // When a hover scrolled isn't known, so only wait for a page that's sure to come.
  if (typeof s.cursorSec !== "number" || (s.cursorAction === "hover" && !isNewPage)) return s.actualStartSec;
  return Math.max(s.actualStartSec, s.cursorSec - EARLY_SEC);
}
