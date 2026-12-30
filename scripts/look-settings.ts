/**
 * Prints a demo's look settings as JSON. Called by prepare-assets.sh:
 *   tsx scripts/look-settings.ts <step file> <timing.json>
 */
import fs from "node:fs";
import { evenViewport, resolveLook } from "./look";

const [stepFile, timingFile] = process.argv.slice(2);
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

try {
  // From the step list rather than timing.json, for the same reason as
  // meta.musicVolume: trying another look should only take a new render.
  const { meta } = read(stepFile);
  const look = resolveLook(meta);
  // Recordings made before askedViewport existed were made at the size asked for.
  const { viewport, askedViewport = viewport } = read(timingFile);
  if (viewport && Math.abs(evenViewport(askedViewport, look.padding).height - viewport.height) > 2) {
    console.error(
      `Note: this recording's shape doesn't suit its padding, so the sides won't match the top and bottom. ` +
        `To even them out, run npm run tts and npm run capture again (unchanged narration is reused).`
    );
  }
  // The composition runs in a browser, which can't look for files itself.
  const isImage = fs.existsSync(look.background);
  console.log(JSON.stringify({ ...look, imagePath: isImage ? look.background : "" }));
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
