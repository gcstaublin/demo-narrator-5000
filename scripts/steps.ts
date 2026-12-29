/**
 * What each step does to the page. Shared by capture.ts (the recording) and
 * check.ts (the rehearsal), so a step that passes one behaves the same in the
 * other.
 */
import type { Page } from "playwright";
import { splitCharacters } from "./typing";

export type Step = {
  id: string;
  action: "goto" | "click" | "fill" | "wait" | "waitFor" | "scroll" | "hover" | "select";
  path?: string;
  selector?: string;
  value?: string;
  ms?: number;
  timeoutMs?: number;
  amount?: number;
  x?: number;
  y?: number;
  narration?: string;
  postDelayMs?: number;
  required?: boolean;
  // What must appear on screen once the step has worked.
  expect?: string;
  // What the camera does when meta.zoom is on: false to ignore this step, or a
  // selector to zoom in on instead of the step's own target.
  zoom?: false | string;
  // false if this step can't wait for the camera, as with a button that's only
  // there briefly.
  cameraPause?: false;
  // Whether the step sends, buys or deletes something. Only check.ts uses it.
  makesChanges?: boolean;
};

// Must match README's documented default for waitFor. Playwright's own
// locator.waitFor() defaults its timeout to 0 (wait forever) when omitted —
// that's a worse failure mode than picking a default ourselves, since a
// step author who forgets timeoutMs would otherwise hang the capture
// indefinitely instead of just moving on after a reasonable wait.
const DEFAULT_WAITFOR_TIMEOUT_MS = 30000;

// How long a step's `expect` gets to appear, unless it sets timeoutMs.
const DEFAULT_EXPECT_TIMEOUT_MS = 10000;

// A step's `path` is always relative to the app rooted at `baseUrl` — it
// should extend baseUrl, never replace it. `new URL(path, baseUrl)` doesn't
// do that: per the URL spec, a leading-slash path discards the *entire*
// path of the base, keeping only its origin. That's invisible for a
// bare-origin baseUrl (https://host) but silently sends every goto to the
// wrong page for any app mounted under a subpath (https://host/app) — a
// common setup for Java/.NET context-path deployments, path-based ingress
// routing, and self-hosted enterprise tools (Jira, Confluence, etc).
function resolveGotoUrl(baseUrl: string, path: string | undefined): string {
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = (path ?? "/").replace(/^\/+/, "");
  return new URL(normalizedPath ? `${trimmedBase}/${normalizedPath}` : trimmedBase).toString();
}

// Inputs whose value is picked rather than typed. They reject partial values,
// so fill() has to set them in one go.
const PICKER_INPUT_TYPES = ["color", "date", "datetime-local", "month", "range", "time", "week"];

// Whether a field ended up with all of `value`, in order. Spacing is ignored,
// and so is punctuation the field added itself, as in "(555) 123-4567".
function containsTyped(result: string, value: string): boolean {
  const wanted = Array.from(value.replace(/\s/g, ""));
  let found = 0;
  for (const char of result.replace(/\s/g, "")) {
    if (char === wanted[found]) found++;
    else if (/[\p{L}\p{N}]/u.test(char)) return false;
  }
  return found === wanted.length;
}

// Replaces the target's text with `value`, visibly typed over `durationMs`.
async function typeInto(page: Page, step: Step, durationMs: number, onWarning: (message: string) => void) {
  const target = page.locator(step.selector!);
  const value = step.value ?? "";
  const type = await target.evaluate((el: any) => (el.control ?? el).type);
  if (PICKER_INPUT_TYPES.includes(type)) {
    await target.fill(value);
    return;
  }

  // fill() types the opening character: it waits for the field to be
  // editable, replaces what's there without first emptying it (which some
  // apps react to), and leaves the caret at the end. A number field refuses
  // a lone "-" or ".", so there the opening runs up to the first digit.
  const chars = splitCharacters(value);
  let typed = type === "number" ? Math.max(1, value.search(/\d/) + 1) : 1;
  await target.fill(chars.slice(0, typed).join(""));

  // The rest goes to whatever has focus, as with a real keyboard, because
  // some fields hand over to another one (e.g. a search overlay) once used.
  // insertText rather than key presses, so a line break in the value can't
  // submit the form.
  const delayMs = durationMs / Math.max(1, chars.length - 1);
  const start = Date.now();
  while (typed < chars.length) {
    await page.waitForTimeout(Math.max(0, start + typed * delayMs - Date.now()));
    // Except passwords: if focus has moved (e.g. a login page focusing its
    // email field late), the rest would be readable in the footage.
    if (type === "password") {
      const focused = await target.evaluate((el: any) => {
        const field = el.control ?? el;
        return field.getRootNode().activeElement === field;
      });
      if (!focused) {
        await target.fill(value);
        break;
      }
    }
    // Usually one character; more if the page can't keep up with the pace.
    const due = Math.max(typed + 1, Math.floor((Date.now() - start) / delayMs) + 1);
    await page.keyboard.insertText(chars.slice(typed, due).join(""));
    typed = due;
  }

  // Typing takes long enough for a page to move focus or redraw the field
  // part-way.
  const result = await target.inputValue({ timeout: 1000 }).catch(() => null);
  if (result !== null && !containsTyped(result, value)) {
    onWarning(`${step.id}: the field doesn't contain exactly what was typed — check the footage.`);
  }
}

/**
 * Does what the step says. `onTarget` runs once its target can be measured;
 * `onWarning` hears of trouble that doesn't stop the step.
 */
export async function performStep(
  page: Page,
  step: Step,
  { baseUrl, typingMs, onTarget, onWarning }: {
    baseUrl: string;
    typingMs: number;
    onTarget: () => Promise<void>;
    onWarning: (message: string) => void;
  }
) {
  switch (step.action) {
    case "goto":
      await page.goto(resolveGotoUrl(baseUrl, step.path));
      break;
    case "click": {
      await onTarget();
      await page.click(step.selector!);
      break;
    }
    case "fill": {
      await onTarget();
      await typeInto(page, step, typingMs, onWarning);
      break;
    }
    case "hover": {
      // Measured after hovering, which has already scrolled and waited. A
      // trial hover beforehand can stall the real one for seconds.
      await page.hover(step.selector!);
      await onTarget();
      // Dwell so a target's CSS :hover transition (the whole point of
      // this action) actually plays out on camera instead of flashing by
      // in a single frame.
      await page.waitForTimeout(step.ms ?? 1000);
      break;
    }
    case "select": {
      // <select> elements aren't fillable — Playwright's page.fill()
      // throws on anything but an <input>/<textarea>/[contenteditable].
      // selectOption() is the dedicated API, matched by value or label.
      await onTarget();
      await page.selectOption(step.selector!, step.value ?? "");
      break;
    }
    case "wait":
      await page.waitForTimeout(step.ms ?? 500);
      break;
    case "waitFor":
      // Swallow the timeout instead of throwing by default — a condition
      // that never arrives (e.g. a reply that doesn't come back in time)
      // should let the demo proceed rather than crash the whole capture.
      // `required: true` opts out of that leniency for preconditions
      // where proceeding anyway would just produce a broken recording
      // further downstream (e.g. confirming login actually succeeded) —
      // better to fail immediately with a clear cause than run 20 more
      // steps into a confusing, unrelated-looking timeout.
      await page
        .locator(step.selector!)
        .waitFor({ timeout: step.timeoutMs ?? DEFAULT_WAITFOR_TIMEOUT_MS })
        .catch(() => {
          const message = `${step.id}: waitFor timed out after ${step.timeoutMs ?? DEFAULT_WAITFOR_TIMEOUT_MS}ms waiting for "${step.selector}"`;
          if (step.required) {
            throw new Error(`${message} — required step, aborting capture.`);
          }
          onWarning(`${message} — proceeding anyway.`);
        });
      break;
    case "scroll": {
      const vp = page.viewportSize()!;
      const x = step.x ?? Math.round(vp.width * 0.3);
      const y = step.y ?? Math.round(vp.height * 0.5);
      await page.mouse.move(x, y);
      // A single big wheel() jump reads as an abrupt, unnatural snap.
      // Split it into small ticks with easing (large steps up front,
      // tapering off) so the capture reads like a real scroll gesture
      // instead of a hard cut to a new scroll position.
      const totalAmount = step.amount ?? 400;
      const tickCount = 14;
      for (let i = 0; i < tickCount; i++) {
        // ease-out: weight ticks so they shrink across the gesture
        const weight = tickCount - i;
        const totalWeight = (tickCount * (tickCount + 1)) / 2;
        const tickAmount = (totalAmount * weight) / totalWeight;
        await page.mouse.wheel(0, tickAmount);
        await page.waitForTimeout(25);
      }
      break;
    }
  }
}

/**
 * Waits for the step's `expect`, if it has one, and throws if it doesn't
 * appear: the step ran without an error but didn't do its job, and everything
 * after it would show the wrong thing.
 */
export async function confirmExpected(page: Page, step: Step) {
  if (!step.expect) return;
  // waitFor steps use timeoutMs for their own wait.
  const timeoutMs =
    (step.action === "waitFor" ? undefined : step.timeoutMs) ?? DEFAULT_EXPECT_TIMEOUT_MS;
  const target = page.locator(step.expect);
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  do {
    // Either can throw if the page changes under it. Several matches may only
    // be passing through, so keep looking then too.
    count = await target.count().catch(() => 0);
    if (count === 1 && (await target.isVisible().catch(() => false))) return;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  throw new Error(
    `${step.id}: the step ran, but what it should lead to never appeared: ${step.expect} ` +
      (count > 1 ? `(matches ${count} things, needs exactly 1)` : count === 1 ? "(on the page, but hidden)" : "(not on the page)")
  );
}

// How long a step's `zoom` target gets to appear.
const ZOOM_TARGET_TIMEOUT_MS = 5000;

/**
 * Where a step's `zoom` target is on screen, once the step is done. The camera
 * is only decoration, so one that can't be found is a warning, not a failure.
 */
export async function findZoomTarget(page: Page, step: Step, onWarning: (message: string) => void) {
  const target = page.locator(step.zoom as string);
  let problem = "it isn't on screen";
  try {
    await target.waitFor({ timeout: ZOOM_TARGET_TIMEOUT_MS });
    const box = await target.boundingBox();
    const view = page.viewportSize()!;
    if (box && box.x < view.width && box.y < view.height && box.x + box.width > 0 && box.y + box.height > 0) {
      return box;
    }
  } catch (err) {
    if ((err as Error).name !== "TimeoutError") problem = String((err as Error).message).split("\n")[0];
  }
  onWarning(`${step.id}: can't zoom in on ${step.zoom}: ${problem}.`);
  return null;
}
