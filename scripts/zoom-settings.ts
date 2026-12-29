/**
 * Prints a demo's camera zoom settings as JSON. Called by prepare-assets.sh:
 *   tsx scripts/zoom-settings.ts <step file> <timing.json> <footage>
 */
import fs from "node:fs";
import { findNewViews } from "./new-views";
import { zoomForRender } from "./zoom";

const [stepFile, timingFile, footage] = process.argv.slice(2);
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

try {
  // From the step list rather than timing.json, for the same reason as
  // meta.musicVolume: trying another zoom should only take a new render.
  const stepList = read(stepFile);
  const timing = read(timingFile);
  const zoom = zoomForRender(stepList, timing);
  const actions = new Map(stepList.steps?.map((s: any) => [s.id, s.action]));
  const steps = timing.steps.map((s: any) => ({ ...s, action: actions.get(s.id) }));
  console.log(JSON.stringify({ ...zoom, newViews: zoom.level > 1 ? findNewViews(steps, footage) : {} }));
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
