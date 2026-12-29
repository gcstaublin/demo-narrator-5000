/**
 * Lines a recording up with the clock. Playwright's recording begins at its
 * first frame, which can be a few tenths of a second after the page opens and
 * differs each time. So capture.ts starts with a flash, like a clapperboard,
 * and finds it in the footage afterwards. prepare-assets.sh trims it off.
 */
import type { Page } from "playwright";
import { execFileSync } from "node:child_process";

// Long enough for the recording to have begun, however slowly.
const BLACK_MS = 600;
const SEARCH_SEC = 10;

/** Turns the empty page black and then white again. Returns the time it turned white. */
export async function flash(page: Page): Promise<number> {
  const turn = (color: string) => page.evaluate(`document.documentElement.style.background = "${color}"`);
  await turn("black");
  await page.waitForTimeout(BLACK_MS);
  await turn("white");
  return Date.now();
}

/** When (seconds into the footage) the flash turned white, or null if it isn't there. */
export function findFlash(footage: string): number | null {
  const fps = 25;
  // One pixel, the average brightness of the whole picture, for each frame.
  const levels = execFileSync("ffmpeg", [
    "-v", "error", "-t", String(SEARCH_SEC), "-i", footage,
    "-vf", `fps=${fps},scale=1:1:flags=area,format=gray`, "-f", "rawvideo", "-",
  ]);
  const black = levels.findIndex((level) => level < 60);
  const white = levels.findIndex((level, i) => black !== -1 && i > black && level > 200);
  return white === -1 ? null : white / fps;
}
