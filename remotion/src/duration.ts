/** How long the finished video is, title cards included. */
export function videoDurationSec(timing: Record<string, any>): number {
  // capture.ts's per-step pacing treats narration length as a *floor*, not a
  // ceiling — a `wait` step's own `ms` can run far longer than its narration
  // budget (e.g. waiting up to 2 minutes for a reply that only takes a few
  // seconds of narration to introduce). Using totalDurationSec alone here
  // would silently truncate the composition to the narration track's length,
  // cutting off whatever happened during the rest of the real capture.
  // actualDurationSec (written by capture.ts from real wall-clock time) is
  // absent only for timing.json files produced before that field existed.
  const effectiveDurationSec = Math.max(
    timing.totalDurationSec ?? 0,
    timing.actualDurationSec ?? 0
  );
  // Intro/outro title cards (tts.ts's meta.introTitle/outroTitle) extend the
  // composition beyond the captured demo itself — 0 when a card isn't set,
  // see Composition.tsx for how these same two fields gate whether the card
  // renders at all.
  const introDurationSec = timing.introDurationSec ?? 0;
  const outroDurationSec = timing.outroDurationSec ?? 0;
  return effectiveDurationSec + 1 + introDurationSec + outroDurationSec;
}
