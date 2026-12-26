import path from "node:path";

/**
 * Where everything generated for one demo lives: output/<step file name>/.
 * Each demo gets its own folder so that working on one never overwrites or
 * mixes with another. scripts/render.sh derives the same folder.
 */
export function demoPaths(stepFile: string) {
  const dir = path.join("output", path.basename(stepFile, ".json"));
  return {
    dir,
    audio: path.join(dir, "audio"),
    timing: path.join(dir, "timing.json"),
    rawCapture: path.join(dir, "raw-capture.webm"),
    videoTmp: path.join(dir, "video-tmp"),
  };
}
