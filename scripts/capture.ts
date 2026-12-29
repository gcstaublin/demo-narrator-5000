/**
 * Drives the real app in a real browser and records the screen, pacing each
 * action to match the narration timing produced by tts.ts. Run tts.ts first.
 *
 * Usage:
 *   npm run capture -- steps/example-flow.json --env staging
 */
import type { Page } from "playwright";
import fs from "node:fs";
import { pauseForCamera } from "../remotion/src/camera";
import { demoPaths } from "./demo-paths";
import { loadConfig, openSession, requireSavedLogin } from "./session";
import { type Step, confirmExpected, findZoomTarget, performStep } from "./steps";
import { findFlash, flash } from "./sync-mark";
import { typingDurationMs } from "./typing";
import { zoomLevel } from "./zoom";

const args = process.argv.slice(2);
const stepFile = args[0];

if (!stepFile) {
  console.error("Usage: npm run capture -- steps/<file>.json --env <env>");
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(stepFile, "utf-8"));

// --env wins if passed explicitly; otherwise fall back to the step list's
// own meta.env (its declared home environment), then "staging". Without
// this fallback, a demo authored with meta.env: "prod" would silently
// capture against staging if --env were ever forgotten on the command line.
const envName = args.includes("--env")
  ? args[args.indexOf("--env") + 1]
  : data.meta?.env ?? "staging";

// Upper bound on scrolling a target into view purely to measure it.
const CURSOR_SCROLL_TIMEOUT_MS = 1000;
// Pause between scrolling to a click's target and clicking it, so that the
// two can be told apart in the footage (see new-views.ts), and by viewers.
const AFTER_SCROLL_MS = 250;

// Which page an address is, leaving out what only filters or scrolls it.
function pageOf(address: string): string {
  const { origin, pathname, hash } = new URL(address);
  return origin + pathname + (/^#[/!]/.test(hash) ? hash : "");
}

// Records where (viewport coordinates) and when (seconds into the recording)
// the synthetic cursor should land for a step. Call it right before the real
// action, except for hover (see there). Returns how long it paused. The target is scrolled into view
// first: Playwright's actions do that themselves, so a position measured
// before it would be off-screen for anything below the fold.
async function recordCursorTarget(
  page: Page,
  step: Step,
  t: any,
  captureStart: number,
  pauseFor: (target: any) => number
): Promise<number> {
  let pausedMs = 0;
  const target = page.locator(step.selector!);
  if (step.action === "click") {
    // A trial run scrolls and waits until the target can really be acted on
    // (e.g. a button that is still disabled) without acting, so the ripple
    // doesn't play before the click. If it times out, so would the action.
    const before = await target.boundingBox();
    await target.click({ trial: true });
    const after = await target.boundingBox();
    if (before && after && Math.hypot(after.x - before.x, after.y - before.y) > 1) {
      await page.waitForTimeout(AFTER_SCROLL_MS);
      pausedMs = AFTER_SCROLL_MS;
    }
  } else if (step.action !== "hover") {
    // fill/select have no trial mode. scrollIntoViewIfNeeded also waits for
    // the target to stop moving, which they don't need, so an element that
    // never settles must not fail the capture here.
    await target.waitFor();
    await target
      .scrollIntoViewIfNeeded({ timeout: CURSOR_SCROLL_TIMEOUT_MS })
      .catch(() => {});
  }
  const box = await target.boundingBox();
  if (!box || !t) return pausedMs;
  t.cursorX = Math.round(box.x + box.width / 2);
  t.cursorY = Math.round(box.y + box.height / 2);
  // How big it is, for framing it when meta.zoom is on.
  t.cursorWidth = Math.round(box.width);
  t.cursorHeight = Math.round(box.height);
  t.cursorAction = step.action;
  t.cursorSec = (Date.now() - captureStart) / 1000;
  // Not for hover, which has already happened.
  const cameraMs = step.action === "hover" ? 0 : pauseFor(t) * 1000;
  if (cameraMs > 0) {
    await page.waitForTimeout(cameraMs);
    t.cursorSec = (Date.now() - captureStart) / 1000;
    pausedMs += cameraMs;
  }
  return pausedMs;
}

async function main() {
  const config = loadConfig(envName);
  const zoom = zoomLevel(data.meta?.zoom);
  const steps: Step[] = data.steps;

  let timing: any = null;
  const out = demoPaths(stepFile);
  const timingPath = out.timing;
  if (fs.existsSync(timingPath)) {
    // If the step list was edited (narration text, timing-affecting fields)
    // after the last `npm run tts` run, timing.json reflects the
    // pre-edit script — capturing against it would pace this recording to
    // narration lengths that no longer match. Refuse rather than silently
    // producing a desynced capture.
    const stepMtime = fs.statSync(stepFile).mtimeMs;
    const timingMtime = fs.statSync(timingPath).mtimeMs;
    if (stepMtime > timingMtime) {
      console.error(
        `${stepFile} has been modified since ${timingPath} was generated. ` +
          `Run \`npm run tts -- ${stepFile}\` again before capturing, so narration ` +
          `audio and pacing match the current step list.`
      );
      process.exit(1);
    }
    timing = JSON.parse(fs.readFileSync(timingPath, "utf-8"));
  } else {
    console.warn(
      `No ${timingPath} found — run \`npm run tts\` first for narration-paced capture. Proceeding with default pacing.`
    );
  }

  // A step list's meta.viewport (resolved by tts.ts into timing.json) wins
  // over the environment's default — viewport is a per-demo decision (this
  // demo wants an iPhone-sized capture) more than an environment one (this
  // env is normally viewed on desktop). Falling back to config.viewport
  // keeps existing step lists working unchanged.
  const viewport = timing?.viewport ?? config.viewport;
  console.log(
    `Viewport: ${viewport.width}x${viewport.height}${timing?.viewport ? "" : " (from config — set meta.viewport in the step list to override)"}`
  );

  requireSavedLogin(config, envName);

  fs.mkdirSync(out.videoTmp, { recursive: true });

  const { browser, context } = await openSession(config, {
    viewport,
    // Resolved into timing.json by tts.ts.
    userAgent: timing?.userAgent,
    recordVideoDir: out.videoTmp,
  });

  const page = await context.newPage();
  // Time zero, which every observed time written to timing.json is relative
  // to. It's found in the footage again below.
  const captureStart = await flash(page);

  const timingById = new Map(
    (timing?.steps ?? []).map((t: any) => [t.id, t])
  );

  // Narration timing sets a *floor* for each step's on-screen time, not a
  // ceiling — a `wait` step's own `ms` can (and for something like "wait up
  // to 2 minutes for a reply" deliberately does) run far longer than its
  // narration budget. Track real wall-clock time across the whole capture so
  // Root.tsx can size the composition to what actually happened instead of
  // silently truncating to the planned narration length.

  // Gives the camera zoom time to get from one target to the next.
  const stepsSoFar: any[] = [];
  const pauseFor = (step: Step) => (target: any) =>
    step.zoom === undefined ? pauseForCamera(stepsSoFar, target, zoom, viewport) : 0;

  for (const step of steps) {
    console.log(`Executing ${step.id}: ${step.action}`);
    let actionStart = Date.now();
    const t = timingById.get(step.id) as any;
    if (t) {
      // When this step really began, as opposed to tts.ts's planned startSec.
      // The composite places narration and captions by this, so a slow page
      // delays them along with the footage instead of leaving them behind.
      t.actualStartSec = (actionStart - captureStart) / 1000;
      // Drop observations left over from an earlier capture of this timing.
      delete t.cursorX;
      delete t.cursorY;
      delete t.cursorWidth;
      delete t.cursorHeight;
      delete t.cursorAction;
      delete t.cursorSec;
      delete t.pageChanged;
      delete t.endSec;
      delete t.zoomSelector;
      delete t.zoomBox;
      delete t.zoomSec;
    }

    const urlBefore = page.url();
    const narrationDurationMs =
      t && typeof t.durationSec === "number" ? t.durationSec * 1000 : 1200;
    const typingMs =
      step.action === "fill" ? typingDurationMs(step.value ?? "", narrationDurationMs) : 0;

    // For actions with an on-screen target, record where the target sits
    // (in viewport coordinates, same space as the recorded video) so the
    // Remotion composite can draw a synthetic cursor traveling between real
    // click/fill points — Playwright's own automated actions never move a
    // visible pointer, so there's nothing to record from the browser itself.
    await performStep(page, step, {
      baseUrl: config.baseUrl,
      typingMs,
      onTarget: async () => {
        // The step counts as starting after any pause, so that its narration
        // still begins with its click, and gets its full time.
        const pausedMs = await recordCursorTarget(page, step, t, captureStart, pauseFor(step));
        actionStart += pausedMs;
        if (t) t.actualStartSec += pausedMs / 1000;
      },
      onWarning: (message) => console.warn(message),
    });
    await confirmExpected(page, step);

    // Measured even if meta.zoom is off, so turning it on later only takes a
    // new render.
    if (typeof step.zoom === "string" && t) {
      t.zoomSelector = step.zoom;
      const box = await findZoomTarget(page, step, (message) => console.warn(message));
      if (box) {
        t.zoomBox = box;
        t.zoomSec = (Date.now() - captureStart) / 1000;
      }
    }

    // Pace this step's total on-screen time (action + dwell) to match its
    // narration clip, so the final composite doesn't need to time-warp
    // footage after the fact. The action itself (page load, click,
    // in-page transition animations) takes real, variable wall-clock time —
    // so we only wait out whatever's left of the budget after the action's
    // own elapsed time, rather than adding the full dwell on top of it.
    // Typing counts as part of the budget, so the finished text always stays
    // up for the gap before the next step, even with no narration.
    // DEFAULT_GAP_MS must match scripts/tts.ts's fallback — see the comment
    // there for why the two have to agree.
    const DEFAULT_GAP_MS = 400;
    const extraDelay = step.postDelayMs ?? DEFAULT_GAP_MS;
    const budgetMs = Math.max(narrationDurationMs, typingMs) + extraDelay;
    const elapsedMs = Date.now() - actionStart;
    const remainingMs = Math.max(0, budgetMs - elapsedMs);
    if (elapsedMs > budgetMs) {
      console.warn(
        `${step.id}: action took ${elapsedMs}ms, longer than its ${budgetMs}ms budget — later steps shift to match.`
      );
    }
    await page.waitForTimeout(remainingMs);
    // Checked last, to give the new page the whole step to open.
    if (t) {
      if (step.action === "goto" || pageOf(page.url()) !== pageOf(urlBefore)) t.pageChanged = true;
      t.endSec = (Date.now() - captureStart) / 1000;
      stepsSoFar.push(step.zoom === false ? { ...t, zoom: false } : t);
    }
  }

  await context.close();
  await browser.close();

  const actualDurationSec = (Date.now() - captureStart) / 1000;

  const recorded = await page.video()?.path();
  if (!recorded) throw new Error("No recording produced.");
  const footageStartSec = findFlash(recorded);
  if (footageStartSec === null) {
    console.warn("The start of the recording couldn't be found, so sound and picture may be slightly out of step.");
  }

  // Persist the viewport and real elapsed capture time back into
  // timing.json so Root.tsx can size the Remotion composition to match the
  // actual recording instead of guessing — these are the resolved/observed
  // values, not just whatever the step list or narration timing predicted.
  fs.writeFileSync(
    timingPath,
    JSON.stringify(
      { ...(timing ?? { totalDurationSec: 0, steps: [] }), viewport, actualDurationSec, footageStartSec: footageStartSec ?? 0 },
      null,
      2
    )
  );

  // Playwright names the recorded file automatically, so ask it for this
  // page's own file rather than looking in the folder: a capture that failed
  // part-way leaves its recording there, and that must never be saved as this
  // one. prepare-assets.sh refuses to render when timing.json is newer than
  // raw-capture.webm (its signal that npm run tts ran after the last
  // capture, so footage pacing is stale) — but timing.json's
  // viewport/duration writeback above always touches it once more at the
  // end of every capture run regardless of whether tts reran, so
  // raw-capture.webm has to end up the newer of the two on every run.
  // Renaming alone doesn't achieve that: fs.renameSync preserves the
  // source file's original mtime (from whenever Playwright's recorder
  // actually finished writing it, well before this point) rather than
  // resetting it — so the mtime has to be bumped explicitly. It's set from
  // timing.json's own mtime, not the clock: a Date only has whole
  // milliseconds, so "now" can land just before a file written in the same
  // millisecond, and Linux's bash compares finely enough to notice.
  fs.renameSync(recorded, out.rawCapture);
  const afterTiming = new Date(fs.statSync(timingPath).mtimeMs + 2);
  fs.utimesSync(out.rawCapture, afterTiming, afterTiming);
  fs.rmSync(out.videoTmp, { recursive: true, force: true });

  console.log(`Saved ${out.rawCapture}`);
}

main();
