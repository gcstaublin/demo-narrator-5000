/**
 * Works out how loud to play a demo's background music, so that it sits a
 * set distance below the narration however loud the track itself is.
 */
import { spawnSync } from "node:child_process";

/** meta.musicVolume's named settings, in decibels below the narration. */
const PRESETS: Record<string, number> = { quieter: 26, standard: 20, louder: 14 };
const DEFAULT_PRESET = "standard";

// Stands in for the narration's loudness in a demo that has none.
const TYPICAL_NARRATION_LUFS = -20;
// What ffmpeg reports for silence, or for audio too short to measure.
const SILENCE_LUFS = -70;

/** Turns meta.musicVolume into decibels below the narration. */
export function musicGapDb(setting: unknown): number {
  const value = setting ?? DEFAULT_PRESET;
  if (typeof value === "string" && Object.hasOwn(PRESETS, value)) return PRESETS[value];
  if (typeof value === "number" && value >= 0) return value;
  throw new Error(
    `meta.musicVolume must be ${Object.keys(PRESETS).map((p) => `"${p}"`).join(", ")}, or a number ` +
      `of decibels below the narration (0 or more, higher is quieter), not ${JSON.stringify(value)}.`
  );
}

/** Overall loudness of some audio, given as ffmpeg inputs, played one after another. */
function loudness(inputs: string[][]): number {
  const filter = `${inputs.map((_, i) => `[${i}:a]`).join("")}concat=n=${inputs.length}:v=0:a=1,ebur128`;
  const { status, stderr } = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", ...inputs.flat(), "-filter_complex", filter, "-f", "null", "-"],
    { encoding: "utf-8", maxBuffer: 1e9 }
  );
  // It also prints running values; the last one covers everything.
  const last = [...(stderr ?? "").matchAll(/\bI:\s+(\S+) LUFS/g)].at(-1);
  if (status !== 0 || !last) {
    throw new Error(`Could not measure the loudness of ${inputs.map((i) => i.at(-1)).join(", ")}:\n${stderr?.slice(-1000)}`);
  }
  return Math.max(SILENCE_LUFS, Number(last[1]));
}

/**
 * The volume (0 to 1) to play `track` at, in a video lasting `videoSec`.
 * Never louder than the original.
 */
export function musicVolume(track: string, narrationClips: string[], gapDb: number, videoSec: number): number {
  // Only what the video plays: the start of a long track, or a short one
  // repeated. The rest of the track may be much louder or softer.
  const music = loudness([["-stream_loop", "-1", "-t", String(videoSec), "-i", track]]);
  if (music <= SILENCE_LUFS) return 0;
  const measured = narrationClips.length ? loudness(narrationClips.map((clip) => ["-i", clip])) : SILENCE_LUFS;
  const narration = measured <= SILENCE_LUFS ? TYPICAL_NARRATION_LUFS : measured;
  return Math.min(1, 10 ** ((narration - gapDb - music) / 20));
}
