/** Plans the drawn cursor's movement. Kept free of Remotion so that it can be tested directly. */
import type { Rect, Size } from "./camera";

export type CursorTarget = { startSec: number; x: number; y: number; isClick: boolean };
type Leg = { startSec: number; endSec: number; from: { x: number; y: number }; to: CursorTarget };

// How long the cursor takes to glide to a target, arriving as it's used.
const TRAVEL_SEC = 0.45;
const FADE_SEC = 0.3;
// When the camera zooms in on a target, the cursor has to lead and the zoom
// follow, or the camera seems to know where to go before the viewer does. So
// it sets off this long before the action, which is before the zoom does (see
// camera.ts's TRAVEL_SEC), and gets there while the zoom is still settling.
const LEAD_START_SEC = 1.15;
const LEAD_END_SEC = 0.35;
// The least time a glide may take before it gives up on arriving early.
const MIN_LEAD_TRAVEL_SEC = 0.3;

const easeInOutCubic = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Where the cursor is at a given time, how visible it is, and the last target
 * it has used. `camera` gives the view of the page (of `size`) at a time.
 */
export function planCursor(targets: CursorTarget[], camera: (sec: number) => Rect, size: Size) {
  const legs: Leg[] = targets.map((to, i) => {
    const previous = targets[i - 1];
    const earliest = previous?.startSec ?? -Infinity;
    // Since the last target, as a zoom before that was for that one.
    const before = camera(Math.max(earliest, to.startSec - LEAD_START_SEC));
    const zoomsIn = camera(to.startSec).width < before.width - 1;
    // Without a zoom, the first target is simply where the cursor appears.
    const from = previous ?? (zoomsIn ? { x: size.width * 0.5, y: size.height * 0.6 } : to);
    const startSec = Math.max(earliest, to.startSec - (zoomsIn ? LEAD_START_SEC : TRAVEL_SEC));
    const early = to.startSec - LEAD_END_SEC;
    const endSec = zoomsIn && early - startSec >= MIN_LEAD_TRAVEL_SEC ? early : to.startSec;
    return { startSec, endSec, from, to };
  });

  return (sec: number): { x: number; y: number; opacity: number; used: CursorTarget | null } | null => {
    if (!legs.length || sec < legs[0].startSec - FADE_SEC) return null;
    const leg = legs.filter((l) => l.startSec <= sec).at(-1) ?? legs[0];
    const p = easeInOutCubic(clamp01((sec - leg.startSec) / Math.max(0.001, leg.endSec - leg.startSec)));
    return {
      x: leg.from.x + (leg.to.x - leg.from.x) * p,
      y: leg.from.y + (leg.to.y - leg.from.y) * p,
      opacity: clamp01((sec - (legs[0].startSec - FADE_SEC)) / FADE_SEC),
      used: targets.filter((t) => t.startSec <= sec).at(-1) ?? null,
    };
  };
}
