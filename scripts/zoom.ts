/** The camera zoom's settings: meta.zoom, and `zoom` on a single step. */

/** meta.zoom's named settings, as how many times larger the page gets at most. */
const PRESETS: Record<string, number> = { off: 1, gentle: 1.35 };
const DEFAULT_PRESET = "off";
// Beyond this the footage is too blurry to be worth looking at.
const MAX_LEVEL = 3;

/** Turns meta.zoom into how many times larger the page gets at most. 1 is no zoom. */
export function zoomLevel(setting: unknown): number {
  const value = setting ?? DEFAULT_PRESET;
  if (typeof value === "string" && Object.hasOwn(PRESETS, value)) return PRESETS[value];
  if (typeof value === "number" && value >= 1 && value <= MAX_LEVEL) return value;
  throw new Error(
    `meta.zoom must be ${Object.keys(PRESETS).map((p) => `"${p}"`).join(", ")}, or a number ` +
      `from 1 (no zoom) to ${MAX_LEVEL}, not ${JSON.stringify(value)}.`
  );
}

/** What's wrong with a step's own `zoom`, if anything. */
export function stepZoomProblem(zoom: unknown): string | null {
  if (zoom === undefined || zoom === false || (typeof zoom === "string" && zoom.trim())) return null;
  return `"zoom" must be false, or a selector for what to zoom in on`;
}

/**
 * What the composition needs: the level, and the steps to leave out. Refuses
 * if a step zooms in on something the recording didn't measure.
 */
export function zoomForRender(stepList: any, timing: any): { level: number; skip: string[] } {
  const level = zoomLevel(stepList.meta?.zoom);
  const skip: string[] = [];
  for (const step of level > 1 ? stepList.steps ?? [] : []) {
    const problem = stepZoomProblem(step.zoom);
    if (problem) throw new Error(`${step.id}: ${problem}.`);
    if (step.zoom === false) skip.push(step.id);
    const recorded = timing.steps.find((t: any) => t.id === step.id)?.zoomSelector;
    if ((step.zoom || undefined) !== recorded && step.zoom !== false) {
      throw new Error(
        `${step.id}: what it zooms in on has changed since the recording. Run npm run tts and ` +
          `npm run capture again (unchanged narration is reused).`
      );
    }
  }
  return { level, skip };
}
