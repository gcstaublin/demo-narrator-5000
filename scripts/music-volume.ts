/**
 * Prints the volume to play a demo's staged music at. Called by
 * prepare-assets.sh:
 *   tsx scripts/music-volume.ts <step file> <timing.json> <music file>
 */
import fs from "node:fs";
import { videoDurationSec } from "../remotion/src/duration";
import { musicGapDb, musicVolume } from "./music";

const [stepFile, timingFile, track] = process.argv.slice(2);
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

try {
  // Read from the step list rather than timing.json, unlike other settings,
  // so that trying another volume only takes a new render. Writing it to
  // timing.json would call for a new recording too.
  const gapDb = musicGapDb(read(stepFile).meta?.musicVolume);
  const timing = read(timingFile);
  const clips = timing.steps.flatMap((s: any) => s.audioFile ?? []);
  const volume = musicVolume(track, clips, gapDb, videoDurationSec(timing));
  console.error(`Music volume: ${(volume * 100).toFixed(1)}% of the track's own, for ${gapDb} dB below the narration`);
  console.log(volume);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
