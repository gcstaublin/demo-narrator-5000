/**
 * Rehearses a step list: runs every step for real in a hidden browser, with
 * no narration, recording or cost, and stops at the first one that doesn't
 * work. Then lists what's on the page, so the next step can be written.
 *
 * The clicks are real, so it only runs on sites marked `"testSite": true`,
 * and stops before a step that sends, buys or deletes something until that
 * step is allowed by name.
 *
 * Usage:
 *   npm run check -- steps/<file>.json [--env <env>] [--page] [--allow <step-id>,<step-id>]
 */
import type { Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { demoPaths } from "./demo-paths";
import { evenViewport, resolveLook } from "./look";
import { Observer } from "./observe";
import { fragileReason, listPage } from "./page-listing";
import { type Config, loadConfig, loginCommand, openSession, requireSavedLogin } from "./session";
import { type Step, confirmExpected, findZoomTarget, performStep } from "./steps";
import { typingDurationMs } from "./typing";
import { stepZoomProblem, zoomLevel } from "./zoom";

// Which fields each action can't do without.
const REQUIRED_FIELDS: Record<string, string[]> = {
  goto: [], click: ["selector"], fill: ["selector", "value"], wait: [], waitFor: ["selector"],
  scroll: [], hover: ["selector"], select: ["selector", "value"],
};
const KNOWN_FIELDS = [
  "id", "action", "path", "selector", "value", "ms", "timeoutMs", "amount", "x", "y",
  "narration", "postDelayMs", "required", "expect", "makesChanges", "zoom", "cameraPause",
];
// Button names that usually mean something real happens. Only a backstop for a
// step that should have been marked: the marking is what counts.
const RISKY_NAME =
  /\b(buy|pay|purchase|order now|place (your )?order|send|invite|submit|confirm|finish|publish|post|delete|erase|remove|archive|deactivate|complete (your )?(order|purchase|booking|payment)|cancel (order|subscription|account)|transfer|donate|book|subscribe|unsubscribe)\b/i;
const FIND_TIMEOUT_MS = 15000;
const SETTLE_TIMEOUT_MS = 3000;
const DEFAULT_GAP_MS = 400; // must match capture.ts's DEFAULT_GAP_MS

class NeedsPermission extends Error {}

/** Mistakes that can be seen without opening the site. */
function problemsIn(steps: any): string[] {
  if (!Array.isArray(steps) || !steps.length) return ["there are no steps"];
  const problems: string[] = [];
  const seen = new Set<string>();
  steps.forEach((step, i) => {
    const name = step.id ?? `step number ${i + 1}`;
    if (!step.id) problems.push(`${name} has no id`);
    else if (seen.has(step.id)) problems.push(`${name}: two steps have this id`);
    seen.add(step.id);
    const required = Object.hasOwn(REQUIRED_FIELDS, step.action) ? REQUIRED_FIELDS[step.action] : null;
    if (!required) problems.push(`${name}: unknown action "${step.action}"`);
    for (const field of required ?? []) {
      if (typeof step[field] !== "string") problems.push(`${name}: ${step.action} needs "${field}"`);
    }
    for (const field of Object.keys(step)) {
      if (!KNOWN_FIELDS.includes(field)) problems.push(`${name}: unknown setting "${field}"`);
    }
    if ("makesChanges" in step && typeof step.makesChanges !== "boolean") {
      problems.push(`${name}: "makesChanges" must be true or false`);
    }
    const zoomProblem = stepZoomProblem(step.zoom);
    if (zoomProblem) problems.push(`${name}: ${zoomProblem}`);
    if ("cameraPause" in step && step.cameraPause !== false) problems.push(`${name}: "cameraPause" can only be false`);
  });
  if (steps[0].action !== "goto") problems.push("the first step must be a goto, to open the site");
  return problems;
}

/** The address without anything after "?" or "#", which can hold secrets. */
function shortUrl(page: Page): string {
  return page.url().replace(/[?#].*$/, "");
}

/**
 * Playwright's errors go on to quote what was being typed, so only the first
 * line is used, with the value taken out in case it's there too.
 */
function safeMessage(err: unknown, step: Step): string {
  const line = String((err as Error).message ?? err).split("\n")[0];
  return step.action === "fill" && step.value ? line.replaceAll(step.value, "...") : line;
}

/**
 * Lets the page finish loading. Never between steps: the recording doesn't
 * wait like this, so a step that needs it would pass here and fail there.
 */
async function settle(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
}

function showsLoginPage(page: Page): Promise<boolean> {
  return page.locator("input[type=password]").filter({ visible: true }).count().then((n) => n > 0, () => false);
}

function assertOnTestSite(page: Page, config: Config) {
  const { protocol, host } = new URL(page.url());
  if (!protocol.startsWith("http") || host === new URL(config.baseUrl).host) return;
  throw new Error(
    `the browser was taken to ${host}, which isn't the test site (${new URL(config.baseUrl).host}). ` +
      `Stopped, because nothing says that site is safe to click around on.`
  );
}

/** Fails unless the step's selector finds exactly one thing. */
async function findTarget(page: Page, step: Step) {
  const target = page.locator(step.selector!);
  await target.first().waitFor({ state: "attached", timeout: FIND_TIMEOUT_MS }).catch((err) => {
    if (err.name !== "TimeoutError") throw err;
    throw new Error(`nothing on the page matches ${step.selector}`);
  });
  const count = await target.count();
  if (count !== 1) throw new Error(`${step.selector} matches ${count} things, needs exactly 1`);
  return target;
}

async function requirePermission(page: Page, step: Step, allowed: string[]) {
  if (allowed.includes(step.id) || step.makesChanges === false) return;
  if (step.makesChanges) {
    throw new NeedsPermission("this step is marked as sending, buying or deleting something");
  }
  if (step.action !== "click") return;
  const label = await page.locator(step.selector!).evaluate((el: any) => {
    // The selector may point at something inside the button, like its icon.
    const button = el.closest("button, a, summary, [role=button], [role=link], [role=menuitem]") ?? el;
    const parts = [button.innerText, button.tagName === "INPUT" && ["submit", "button", "image"].includes(button.type) ? button.value : ""];
    for (const node of [button, ...button.querySelectorAll("*")]) {
      parts.push(node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("alt"));
      if (node.tagName.toLowerCase() === "title") parts.push(node.textContent);
    }
    for (const id of (button.getAttribute("aria-labelledby") ?? "").split(/\s+/)) {
      parts.push(id && button.getRootNode().getElementById(id)?.textContent);
    }
    return parts.filter(Boolean).join(" ");
  });
  const word = label.match(RISKY_NAME)?.[0];
  if (word) {
    throw new NeedsPermission(
      `this button says "${word}", so it may send, buy or delete something. ` +
        `Mark the step "makesChanges": true if it does, or false if it's harmless`
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const stepFile = args[0];
  if (!stepFile || stepFile.startsWith("--")) {
    console.error("Usage: npm run check -- steps/<file>.json [--env <env>] [--page] [--allow <step-id>,<step-id>]");
    process.exit(1);
  }
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const data = JSON.parse(fs.readFileSync(stepFile, "utf-8"));
  const meta = data.meta ?? {};
  const envName = option("--env") ?? meta.env ?? "staging"; // same rule as capture.ts
  const allowed = (option("--allow") ?? "").split(",").filter(Boolean);

  const problems = problemsIn(data.steps);
  const steps: Step[] = data.steps;
  let zoom = 1;
  try {
    zoom = zoomLevel(meta.zoom);
  } catch (err) {
    problems.push((err as Error).message);
  }
  try {
    resolveLook(meta);
  } catch (err) {
    problems.push((err as Error).message);
  }
  for (const id of allowed) {
    if (!steps?.some?.((s) => s.id === id)) problems.push(`--allow names "${id}", which isn't a step`);
  }
  if (problems.length) {
    console.error(`${stepFile} needs fixing first:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }

  const config = loadConfig(envName);
  if (config.testSite !== true) {
    console.error(
      `Not rehearsing on ${config.baseUrl}: config/${envName}.json doesn't say it's a test site.\n` +
        `Rehearsing really clicks things. If this is a test, staging or practice site, and not\n` +
        `the live one, the user can confirm that and "testSite": true can be added to the file.`
    );
    process.exit(1);
  }
  requireSavedLogin(config, envName);

  // The same size as the recording, as it decides what's on screen.
  const viewport = evenViewport(meta.viewport ?? config.viewport, meta.padding);
  const { browser, context } = await openSession(config, {
    viewport,
    userAgent: meta.userAgent,
  });
  context.setDefaultTimeout(FIND_TIMEOUT_MS);
  const page = await context.newPage();

  let warnings = 0;
  const warn = (message: string) => {
    warnings++;
    console.warn(`  WARNING: ${message}`);
  };
  context.on("page", () => warn("this opened a new tab or window, which steps can't follow and the recording won't show"));
  // Same as Playwright's own handling when nobody listens, as in the
  // recording: "Leave this page?" is agreed to and anything else cancelled.
  page.on("dialog", (dialog) => {
    if (dialog.type() === "beforeunload") {
      dialog.accept().catch(() => {});
      return;
    }
    warn(`a browser pop-up ("${dialog.message()}") was answered with Cancel, as it will be in the recording`);
    dialog.dismiss().catch(() => {});
  });

  // With an expired session the site shows its login page instead, where every
  // later step would fail for a reason that isn't its own.
  let provenSignedIn = !config.storageStatePath;
  const signInAgain = `Sign in again with:\n  ${loginCommand(envName)}`;

  const started = Date.now();
  const observer = new Observer(page, () => (Date.now() - started) / 1000, zoom, viewport);
  let exitCode = 0;
  for (const [i, step] of steps.entries()) {
    console.log(`${i + 1}/${steps.length} ${step.id}: ${step.action} ${step.selector ?? step.path ?? ""}`);
    try {
      if (step.action !== "goto") assertOnTestSite(page, config);
      if (step.selector && step.action !== "waitFor") await findTarget(page, step);
      if (step.expect && step.action !== "goto") {
        const showing = await page.locator(step.expect).filter({ visible: true }).count();
        if (showing) throw new Error(`its "expect" is already on screen beforehand, so it can't prove anything: ${step.expect}`);
      }
      await requirePermission(page, step, allowed);
      for (const selector of [step.selector, step.expect, step.zoom || undefined]) {
        const reason = selector && fragileReason(selector);
        if (reason) warn(`${selector} ${reason}, so it may break when the site changes`);
      }

      // Again, as the page may have moved on while the target was looked for.
      if (step.action !== "goto") assertOnTestSite(page, config);
      const t: any = {};
      let stepStarted = Date.now();
      // The recording's pauses for the camera, which a step has to survive.
      if (zoom > 1) stepStarted += await observer.begin(step, t);
      const typingMs = step.action === "fill" ? typingDurationMs(step.value ?? "", 0) : 0;
      await performStep(page, step, {
        baseUrl: config.baseUrl,
        typingMs,
        onTarget: async () => {
          if (zoom > 1) stepStarted += await observer.target(step, t);
        },
        onWarning: (message) => warn(message.replace(`${step.id}: `, "")),
      });
      await confirmExpected(page, step);
      if (step.zoom) await findZoomTarget(page, step, (message) => warn(message.replace(`${step.id}: `, "")));
      // The pause the recording makes after a step without narration, which is
      // the soonest it could go on.
      const budgetMs = typingMs + (step.postDelayMs ?? DEFAULT_GAP_MS);
      await page.waitForTimeout(Math.max(0, budgetMs - (Date.now() - stepStarted)));
      if (zoom > 1) observer.end(step, t);
      assertOnTestSite(page, config);
      if (step.action === "waitFor") {
        const count = await page.locator(step.selector!).count();
        if (count > 1) throw new Error(`${step.selector} matches ${count} things, needs exactly 1`);
      }
      // Using something on the page, or seeing what was expected, settles it.
      if (step.expect || (step.selector && step.action !== "waitFor")) provenSignedIn = true;
      if (i === steps.length - 1) {
        await settle(page);
        assertOnTestSite(page, config);
        if (!provenSignedIn && (await showsLoginPage(page))) throw new Error("the site is showing its login page");
      }
    } catch (err) {
      if (err instanceof NeedsPermission) {
        exitCode = 2;
        console.error(
          `\nSTOPPED before ${step.id}: ${err.message}.\n` +
            `Every step before it works. Ask the user, and only if they agree run again with: --allow ${[...allowed, step.id].join(",")}` +
            (allowed.length ? `\nThat would also do these once more: ${allowed.join(", ")}` : "")
        );
      } else {
        exitCode = 1;
        console.error(`\nFAILED at ${step.id}: ${safeMessage(err, step).replace(`${step.id}: `, "")}`);
        if (zoom > 1 && observer.cameraMs > 0) {
          console.error(
            `The recording waits ${(observer.cameraMs / 1000).toFixed(1)}s before this step so the camera can move. If that's too long ` +
              `for something that's only there briefly, set "cameraPause": false on the step.`
          );
        }
        if (!provenSignedIn) {
          await settle(page);
          const showing = await showsLoginPage(page);
          console.error(`${showing ? "The site is asking you to sign in, so" : "If the site is asking you to sign in,"} the saved login has expired. ${signInAgain}`);
        }
      }
      break;
    }
  }

  if (exitCode !== 0 || args.includes("--page")) {
    await settle(page);
    const screenshot = path.join(demoPaths(stepFile).dir, "check.png");
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot }).catch(() => {});
    console.log(`\nThe page now: ${shortUrl(page)}  (picture: ${screenshot})`);
    console.log(await listPage(page));
  }
  await context.close();
  await browser.close();

  if (exitCode === 0) {
    const unproven = steps.filter((s) => s.action === "click" && !s.expect).map((s) => s.id);
    console.log(
      `\nPASSED: all ${steps.length} steps ran in ${Math.round((Date.now() - started) / 1000)}s` +
        (warnings ? `, with ${warnings} warning(s) above.` : ".")
    );
    if (unproven.length) console.log(`Clicks with no "expect", so only known not to fail: ${unproven.join(", ")}`);
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(String(err.message ?? err).split("\n")[0]);
  process.exit(1);
});
