/**
 * Notes what each step does and when, for the drawn cursor and the camera
 * zoom, and makes the pauses those need. Shared by capture.ts and check.ts, so
 * that a button which doesn't outlast a pause is caught in the rehearsal.
 */
import type { Locator, Page } from "playwright";
import { type Size, pauseForCamera } from "../remotion/src/camera";
import type { Step } from "./steps";

// Upper bound on scrolling a target into view purely to measure it.
const SCROLL_TIMEOUT_MS = 1000;
// Pauses before and after scrolling to a target, so that the footage shows a
// new page, the scroll and the action apart (see new-views.ts), and so do
// viewers' eyes.
const BEFORE_SCROLL_MS = 150;
const AFTER_SCROLL_MS = 250;
// The recording can be slightly ahead of the clock.
const SCROLL_MARGIN_SEC = 0.05;

/** What one step did, as kept in its timing.json entry. Times are in seconds. */
const OBSERVED = [
  "cursorX", "cursorY", "cursorWidth", "cursorHeight", "cursorAction", "cursorSec",
  "scrollSec", "pageChanged", "endSec", "zoomSelector", "zoomBox", "zoomSec",
];

// Which page an address is, leaving out what only filters or scrolls it.
function pageOf(address: string): string {
  const { origin, pathname, hash } = new URL(address);
  return origin + pathname + (/^#[/!]/.test(hash) ? hash : "");
}

export class Observer {
  private stepsSoFar: any[] = [];
  private pageBefore = "";
  /** How long the current step was held up for the camera. */
  cameraMs = 0;

  constructor(
    private page: Page,
    private now: () => number,
    private zoom: number,
    private viewport: Size
  ) {}

  /** Call as a step begins. Returns how long it paused, in milliseconds. */
  async begin(step: Step, t: any): Promise<number> {
    // Drop observations left over from an earlier capture of this timing.
    for (const key of OBSERVED) delete t[key];
    t.actualStartSec = this.now();
    this.pageBefore = pageOf(this.page.url());
    this.cameraMs = 0;
    // The rest pause once their target is ready, in target().
    const pausesLater = ["goto", "click", "fill", "select"].includes(step.action);
    if (step.zoom !== false || pausesLater) return 0;
    return this.waitForCamera(step, t);
  }

  /**
   * Records where (viewport coordinates) and when the drawn cursor should land
   * for a step. Call it right before the real action, except for hover, which
   * has to come first. Returns how long it paused, in milliseconds.
   */
  async target(step: Step, t: any): Promise<number> {
    const target = this.page.locator(step.selector!);
    const hovered = step.action === "hover";
    let pausedMs = hovered ? 0 : await this.scrollTo(target, step, t);
    if (!(await this.measure(target, t))) return pausedMs;
    t.cursorAction = step.action;
    t.cursorSec = this.now();
    const cameraMs = hovered ? 0 : await this.waitForCamera(step, t);
    if (cameraMs > 0) {
      // Again, as the page may have moved it in the meantime.
      await this.measure(target, t);
      t.cursorSec = this.now();
    }
    return pausedMs + cameraMs;
  }

  /** Call once a step is over, dwell included, to give a new page all that time to open. */
  end(step: Step, t: any) {
    if (step.action === "goto" || pageOf(this.page.url()) !== this.pageBefore) t.pageChanged = true;
    t.endSec = this.now();
    this.stepsSoFar.push(step.zoom === false ? { ...t, zoom: false } : t);
  }

  /**
   * Scrolls to a target first: Playwright's actions do that themselves, so a
   * position measured before it would be off-screen for anything below the fold.
   */
  private async scrollTo(target: Locator, step: Step, t: any): Promise<number> {
    let pausedMs = 0;
    await target.waitFor();
    const before = await target.boundingBox();
    const { width, height } = this.viewport;
    if (before && (before.x < 0 || before.y < 0 || before.x + before.width > width || before.y + before.height > height)) {
      await this.page.waitForTimeout(BEFORE_SCROLL_MS);
      pausedMs += BEFORE_SCROLL_MS;
    }
    const scrollSec = this.now() - SCROLL_MARGIN_SEC;
    if (step.action === "click") {
      // A trial run scrolls and waits until the target can really be acted on
      // (e.g. a button that is still disabled) without acting, so the ripple
      // doesn't play before the click. If it times out, so would the action.
      await target.click({ trial: true });
    } else {
      // fill/select have no trial mode. scrollIntoViewIfNeeded also waits for
      // the target to stop moving, which they don't need, so an element that
      // never settles must not fail the capture here.
      await target.scrollIntoViewIfNeeded({ timeout: SCROLL_TIMEOUT_MS }).catch(() => {});
    }
    const after = await target.boundingBox();
    if (before && after && Math.hypot(after.x - before.x, after.y - before.y) > 1) {
      t.scrollSec = scrollSec;
      await this.page.waitForTimeout(AFTER_SCROLL_MS);
      pausedMs += AFTER_SCROLL_MS;
    }
    return pausedMs;
  }

  private async measure(target: Locator, t: any): Promise<boolean> {
    const box = await target.boundingBox({ timeout: SCROLL_TIMEOUT_MS }).catch(() => null);
    if (!box) return false;
    t.cursorX = Math.round(box.x + box.width / 2);
    t.cursorY = Math.round(box.y + box.height / 2);
    // How big it is, for framing it when meta.zoom is on.
    t.cursorWidth = Math.round(box.width);
    t.cursorHeight = Math.round(box.height);
    return true;
  }

  /** Gives the camera time to get from the last target to this step. */
  private async waitForCamera(step: Step, t: any): Promise<number> {
    if (step.cameraPause === false) return 0;
    // One that points the camera elsewhere is itself seen on the full page.
    const next = step.zoom === undefined ? t : { ...t, zoom: false };
    this.cameraMs = Math.ceil(pauseForCamera(this.stepsSoFar, next, this.zoom, this.viewport) * 1000);
    if (this.cameraMs > 0) await this.page.waitForTimeout(this.cameraMs);
    return this.cameraMs;
  }
}
