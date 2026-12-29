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
// Long enough to be recorded before a page that loads at once replaces it.
const WHITE_MS = 200;
// How much later than planned the flash may show up, on a busy machine.
const SLACK_SEC = 0.6;

/** Turns the empty page black and then white for a moment. Returns the time right after it. */
export async function flash(page: Page): Promise<number> {
  const turn = (color: string) => page.evaluate(`document.documentElement.style.background = "${color}"`);
  await turn("black");
  await page.waitForTimeout(BLACK_MS);
  await turn("white");
  const turnedWhite = Date.now();
  await page.waitForTimeout(WHITE_MS);
  return turnedWhite + WHITE_MS;
}

/**
 * When (seconds into the footage) the flash was over. If its white can't be
 * found it's worked out from the black, and `exact` is false.
 */
export function findFlash(footage: string): { sec: number; exact: boolean } {
  const fps = 25;
  // Only where the flash can be: a dark app may well turn white later on.
  const longestSec = BLACK_MS / 1000 + SLACK_SEC;
  // One pixel, the average brightness of the whole picture, for each frame.
  const levels = execFileSync("ffmpeg", [
    "-v", "error", "-t", String(SLACK_SEC + longestSec), "-i", footage,
    "-vf", `fps=${fps},scale=1:1:flags=area,format=gray`, "-f", "rawvideo", "-",
  ]);
  const black = levels.findIndex((level) => level < 60);
  if (black === -1 || black / fps > SLACK_SEC) return { sec: 0, exact: false };
  const white = levels.findIndex((level, i) => i > black && (i - black) / fps <= longestSec && level > 200);
  return white === -1
    ? { sec: black / fps + (BLACK_MS + WHITE_MS) / 1000, exact: false }
    : { sec: white / fps + WHITE_MS / 1000, exact: true };
}
