/**
 * Drives the real app in a real browser and records the screen, pacing each
 * action to match the narration timing produced by tts.ts. Run tts.ts first.
 *
 * Usage:
 *   npm run capture -- steps/example-flow.json --env staging
 */
import { chromium, type Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { demoPaths } from "./demo-paths";
import { splitCharacters, typingDurationMs } from "./typing";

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

type Step = {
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
};

// Must match README's documented default for waitFor. Playwright's own
// locator.waitFor() defaults its timeout to 0 (wait forever) when omitted —
// that's a worse failure mode than picking a default ourselves, since a
// step author who forgets timeoutMs would otherwise hang the capture
// indefinitely instead of just moving on after a reasonable wait.
const DEFAULT_WAITFOR_TIMEOUT_MS = 30000;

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

// Upper bound on scrolling a target into view purely to measure it.
const CURSOR_SCROLL_TIMEOUT_MS = 1000;

// Records where (viewport coordinates) and when (seconds into the recording)
// the synthetic cursor should land for a step. Call it right before the real
// action, except for hover (see there). The target is scrolled into view
// first: Playwright's actions do that themselves, so a position measured
// before it would be off-screen for anything below the fold.
async function recordCursorTarget(
  page: Page,
  step: Step,
  t: any,
  captureStart: number
) {
  const target = page.locator(step.selector!);
  if (step.action === "click") {
    // A trial run scrolls and waits until the target can really be acted on
    // (e.g. a button that is still disabled) without acting, so the ripple
    // doesn't play before the click. If it times out, so would the action.
    await target.click({ trial: true });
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
  if (!box || !t) return;
  t.cursorX = Math.round(box.x + box.width / 2);
  t.cursorY = Math.round(box.y + box.height / 2);
  t.cursorAction = step.action;
  t.cursorSec = (Date.now() - captureStart) / 1000;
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
async function typeInto(page: Page, step: Step, durationMs: number) {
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
    console.warn(`${step.id}: the field doesn't contain exactly what was typed — check the footage.`);
  }
}

async function main() {
  const config = JSON.parse(
    fs.readFileSync(path.join("config", `${envName}.json`), "utf-8")
  );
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

  if (config.storageStatePath && !fs.existsSync(config.storageStatePath)) {
    console.error(
      `No storageState found at ${config.storageStatePath}. Run:\n` +
        `  npx tsx auth/capture-login.ts --env ${envName}\n` +
        `first to authenticate.`
    );
    process.exit(1);
  }

  fs.mkdirSync(out.videoTmp, { recursive: true });

  // Some target apps' client-side browser detection flags Playwright's
  // bundled Chromium as unsupported (shows a "This browser is not
  // supported" banner) even with a spoofed desktop Chrome UA — that
  // detection can look past the UA string at engine-level signals real
  // Chrome has and bundled Chromium doesn't. Setting `browserChannel` in an
  // env's config launches real Chrome instead (still headless). Opt-in per
  // environment — absent by default, so other environments keep launching
  // bundled Chromium unchanged (no new install requirement for them).
  console.log(
    config.browserChannel
      ? `Launching real Chrome (channel: ${config.browserChannel}) ...`
      : "Launching bundled Chromium ..."
  );
  const browser = await chromium.launch({
    headless: true,
    channel: config.browserChannel || undefined,
  });

  // Playwright's default UA advertises itself as headless/automated (e.g.
  // "HeadlessChrome"), which some target apps' client-side browser-detection
  // flags as unsupported mid-session — see issue #6. Build a default that
  // looks like a real desktop Chrome by taking the real bundled Chromium
  // version (so it never goes stale) and dropping the "Headless" tell,
  // rather than hardcoding a version string that would drift out of date.
  const chromeVersion = browser.version();
  const defaultUserAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  // meta.userAgent (resolved into timing.json by tts.ts) wins over the env's
  // default, same precedence as viewport — a per-demo decision beats a
  // per-environment one.
  const userAgent = timing?.userAgent ?? config.userAgent ?? defaultUserAgent;
  console.log(
    `User-Agent: ${userAgent}${
      timing?.userAgent ?? config.userAgent
        ? ""
        : " (default desktop Chrome UA — set meta.userAgent or config.userAgent to override)"
    }`
  );

  const context = await browser.newContext({
    storageState: config.storageStatePath ?? undefined,
    viewport,
    recordVideo: { dir: out.videoTmp, size: viewport },
    userAgent,
  });

  // storageState only covers cookies + localStorage. Auth SDKs that keep
  // tokens in sessionStorage (e.g. this app's embedded Okta widget) need
  // that replayed too, or every page load looks logged-out. See the
  // matching capture note in auth/capture-login.ts.
  if (config.storageStatePath) {
    const sessionStoragePath = (config.storageStatePath as string).replace(
      /\.json$/,
      ".sessionStorage.json"
    );
    if (fs.existsSync(sessionStoragePath)) {
      const sessionStorageDump = JSON.parse(
        fs.readFileSync(sessionStoragePath, "utf-8")
      );
      await context.addInitScript((dump: Record<string, string>) => {
        for (const [key, value] of Object.entries(dump)) {
          window.sessionStorage.setItem(key, value);
        }
      }, sessionStorageDump);
    }
  }

  const page = await context.newPage();
  // Playwright starts recording when the page is created, so this is time
  // zero of the footage. Every observed time written to timing.json is
  // relative to it.
  const captureStart = Date.now();

  const timingById = new Map(
    (timing?.steps ?? []).map((t: any) => [t.id, t])
  );

  // Narration timing sets a *floor* for each step's on-screen time, not a
  // ceiling — a `wait` step's own `ms` can (and for something like "wait up
  // to 2 minutes for a reply" deliberately does) run far longer than its
  // narration budget. Track real wall-clock time across the whole capture so
  // Root.tsx can size the composition to what actually happened instead of
  // silently truncating to the planned narration length.

  for (const step of steps) {
    console.log(`Executing ${step.id}: ${step.action}`);
    const actionStart = Date.now();
    const t = timingById.get(step.id) as any;
    if (t) {
      // When this step really began, as opposed to tts.ts's planned startSec.
      // The composite places narration and captions by this, so a slow page
      // delays them along with the footage instead of leaving them behind.
      t.actualStartSec = (actionStart - captureStart) / 1000;
      // Drop observations left over from an earlier capture of this timing.
      delete t.cursorX;
      delete t.cursorY;
      delete t.cursorAction;
      delete t.cursorSec;
    }

    const narrationDurationMs =
      t && typeof t.durationSec === "number" ? t.durationSec * 1000 : 1200;
    const typingMs =
      step.action === "fill" ? typingDurationMs(step.value ?? "", narrationDurationMs) : 0;

    // For actions with an on-screen target, record where the target sits
    // (in viewport coordinates, same space as the recorded video) so the
    // Remotion composite can draw a synthetic cursor traveling between real
    // click/fill points — Playwright's own automated actions never move a
    // visible pointer, so there's nothing to record from the browser itself.
    switch (step.action) {
      case "goto":
        await page.goto(resolveGotoUrl(config.baseUrl, step.path));
        break;
      case "click": {
        await recordCursorTarget(page, step, t, captureStart);
        await page.click(step.selector!);
        break;
      }
      case "fill": {
        await recordCursorTarget(page, step, t, captureStart);
        await typeInto(page, step, typingMs);
        break;
      }
      case "hover": {
        // Measured after hovering, which has already scrolled and waited. A
        // trial hover beforehand can stall the real one for seconds.
        await page.hover(step.selector!);
        await recordCursorTarget(page, step, t, captureStart);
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
        await recordCursorTarget(page, step, t, captureStart);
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
            console.warn(`${message} — proceeding anyway.`);
          });
        break;
      case "scroll": {
        const vp = page.viewportSize() ?? viewport;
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
  }

  await context.close();
  await browser.close();

  const actualDurationSec = (Date.now() - captureStart) / 1000;

  // Persist the viewport and real elapsed capture time back into
  // timing.json so Root.tsx can size the Remotion composition to match the
  // actual recording instead of guessing — these are the resolved/observed
  // values, not just whatever the step list or narration timing predicted.
  fs.writeFileSync(
    timingPath,
    JSON.stringify(
      { ...(timing ?? { totalDurationSec: 0, steps: [] }), viewport, actualDurationSec },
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
  const recorded = await page.video()?.path();
  if (!recorded) throw new Error("No recording produced.");
  fs.renameSync(recorded, out.rawCapture);
  const afterTiming = new Date(fs.statSync(timingPath).mtimeMs + 2);
  fs.utimesSync(out.rawCapture, afterTiming, afterTiming);
  fs.rmSync(out.videoTmp, { recursive: true, force: true });

  console.log(`Saved ${out.rawCapture}`);
}

main();
