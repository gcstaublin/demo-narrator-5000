/**
 * Runs the real pipeline (tts -> capture -> render) against test/page.html
 * with stand-in narration, then measures the finished video itself. Sync is
 * judged from its picture and soundtrack rather than from timing.json, since
 * a bug in the pipeline can make timing.json wrong too.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, test } from "node:test";
import { type Rgb, Workspace, colorOverTime, findClip, readAudio, startServer, writeImage } from "./helpers";

const VIEWPORT = { width: 800, height: 600 };
const FPS = 30;
const PADDING = 96;
const INTRO_SEC = 1;
// Half-size output renders faster; positions below are scaled to match.
const RENDER_SCALE = 0.5;
// About where a viewer starts to notice sound and picture disagreeing.
const MAX_SYNC_ERROR_SEC = 0.2;
// Clips really in a soundtrack score about 0.96; unrelated ones up to 0.4.
const CLIP_PRESENT = 0.6;
// Longer than the first step's narration, so every later step runs late.
const PAGE_DELAY_MS = 3000;

// Must match test/page.html, and differ by more than near() tolerates.
const TARGET_COLORS: Record<string, Rgb> = {
  "#start": [0, 0, 255],
  "#below": [0, 128, 255],
  "#late": [0, 0, 128],
  "#moving": [0, 255, 0],
  "#choice": [255, 0, 0],
  "#card": [255, 0, 255],
};

const narrated = (step: Record<string, unknown>) => ({
  ...step,
  narration: `Narration for ${step.id}`,
});

const DEMO = {
  meta: {
    env: "test",
    viewport: VIEWPORT,
    padding: PADDING,
    musicPath: null,
    introTitle: "Test",
    introDurationSec: INTRO_SEC,
  },
  steps: [
    narrated({ id: "open", action: "goto", path: "/" }),
    narrated({ id: "start", action: "click", selector: "#start" }),
    narrated({ id: "type", action: "fill", selector: "#moving", value: "hi" }),
    narrated({ id: "choose", action: "select", selector: "#choice", value: "b" }),
    narrated({ id: "point", action: "hover", selector: "#card" }),
    narrated({ id: "below", action: "click", selector: "#below" }),
    narrated({ id: "late", action: "click", selector: "#late" }),
    // "late" overruns, so without this the next ripple would overlap its own.
    narrated({ id: "pause", action: "wait" }),
    // Several short steps in a row, where per-clip drift would add up.
    ...[1, 2, 3, 4, 5, 6].map((n) =>
      narrated({ id: `tap${n}`, action: "click", selector: "#late" })
    ),
  ],
};

// Made at the same time as DEMO, stage by stage, and reusing its step ids
// with different narration, so anything the two share would show up.
const OTHER_DEMO = {
  meta: {
    env: "test",
    viewport: VIEWPORT,
    padding: PADDING,
    musicPath: null,
    background: "assets/green background.png",
  },
  steps: [
    { id: "open", action: "goto", path: "/", narration: "Other narration for open" },
    { id: "start", action: "click", selector: "#start", narration: "Other narration for start" },
  ],
};
const CLICKS = DEMO.steps.filter((s: any) => s.action === "click") as any[];

const near = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]) < 70);

function assertInSync(actualSec: number, expectedSec: number, what: string) {
  const error = actualSec - expectedSec;
  assert.ok(
    Math.abs(error) <= MAX_SYNC_ERROR_SEC,
    `${what}: off by ${error.toFixed(2)}s (${actualSec.toFixed(2)}s vs ${expectedSec.toFixed(2)}s)`
  );
}

/** Where a point on the recorded page ends up in the rendered video. */
function toVideo(x: number, y: number) {
  const scale = Math.min(
    (1920 - PADDING * 2) / VIEWPORT.width,
    (1080 - PADDING * 2) / VIEWPORT.height
  );
  return {
    x: ((1920 - VIEWPORT.width * scale) / 2 + x * scale) * RENDER_SCALE,
    y: ((1080 - VIEWPORT.height * scale) / 2 + y * scale) * RENDER_SCALE,
  };
}

/** Times at which the page's marker bar changes colour, one per real click. */
function clickTimes(video: string): number[] {
  const { x, y } = toVideo(VIEWPORT.width / 2, 40);
  const times: number[] = [];
  let last = "";
  colorOverTime(video, x, y, 10, FPS).forEach((color, frame) => {
    const now = near(color, [255, 0, 0]) ? "red" : near(color, [0, 255, 0]) ? "green" : last;
    if (now !== last) times.push(frame / FPS);
    last = now;
  });
  return times;
}

describe("full pipeline", () => {
  let ws: Workspace;
  let server: Awaited<ReturnType<typeof startServer>>;
  let timing: any;
  let clicks: number[];
  let failed = false;

  const check = (name: string, fn: () => void) =>
    test(name, () => {
      try {
        fn();
      } catch (err) {
        failed = true;
        throw err;
      }
    });

  before(async () => {
    ws = new Workspace();
    server = await startServer(PAGE_DELAY_MS);
    failed = true; // until every stage has succeeded
    ws.write("config/test.json", { baseUrl: server.baseUrl, viewport: VIEWPORT });
    ws.write("steps/demo.json", DEMO);
    ws.write("steps/other.json", OTHER_DEMO);
    writeImage(ws.path("assets/green background.png"), "0x00ff00");
    const scale = `--scale=${RENDER_SCALE}`;
    for (const [script, ...args] of [
      ["tts", "steps/demo.json"],
      ["tts", "steps/other.json"],
      ["capture", "steps/demo.json"],
      ["capture", "steps/other.json"],
      ["render", "steps/demo.json", scale],
      // Twice, since rendering must not make its own footage look out of date.
      ["render", "steps/other.json", scale, "--frames=0-1"],
      ["render", "steps/other.json", scale],
    ]) {
      const { code, output } = await ws.run(script, args);
      assert.equal(code, 0, `npm run ${script} ${args.join(" ")} failed:\n${output.slice(-3000)}`);
    }
    timing = ws.timing("demo");
    clicks = clickTimes(ws.path("output/demo/final.mp4"));
    failed = false;
  });

  after(() => {
    server?.close();
    if (failed) console.log(`Files kept for inspection: ${ws.dir}`);
    else ws?.remove();
  });

  check("each click step clicks exactly once", () => {
    assert.equal(clicks.length, CLICKS.length);
  });

  check("narration is heard as its step happens on screen", () => {
    const track = readAudio(ws.path("output/demo/final.mp4"));
    CLICKS.forEach((step, i) => {
      const { atSec, match } = findClip(readAudio(ws.path(`output/demo/audio/${step.id}.mp3`)), track);
      assert.ok(match > CLIP_PRESENT, `${step.id}: narration not found in the video (match ${match.toFixed(2)})`);
      // "late" starts talking on time, then waits for its button.
      if (step.id !== "late") assertInSync(atSec, clicks[i], `${step.id} narration vs click`);
    });
  });

  check("the click ripple plays when the click happens", () => {
    CLICKS.forEach((step, i) => {
      const { cursorX, cursorY } = timing.steps.find((s: any) => s.id === step.id);
      const { x, y } = toVideo(cursorX, cursorY);
      // Up and left of the cursor's tip, clear of the arrow itself. The
      // ripple is yellow and the buttons have no red, so it shows as red rising.
      const reds = colorOverTime(ws.path("output/demo/final.mp4"), x - 2, y - 2, 4, FPS).map(([r]) => r);
      const from = Math.round((i ? clicks[i - 1] + 0.8 : clicks[0] - 1) * FPS);
      const frame = reds.findIndex((r, f) => f >= from && r - reds[f - 1] > 60);
      assert.notEqual(frame, -1, `${step.id}: no ripple found`);
      assertInSync(frame / FPS, clicks[i], `${step.id} ripple vs click`);
    });
  });

  check("the cursor lands on its target", () => {
    for (const step of DEMO.steps as any[]) {
      if (!step.selector) continue;
      const t = timing.steps.find((s: any) => s.id === step.id);
      assert.equal(typeof t.cursorX, "number", `${step.id}: no cursor recorded`);
      assert.ok(
        t.cursorX >= 0 && t.cursorX < VIEWPORT.width && t.cursorY >= 0 && t.cursorY < VIEWPORT.height,
        `${step.id}: cursor is off screen at ${t.cursorX},${t.cursorY}`
      );
      const colors = colorOverTime(ws.path("output/demo/raw-capture.webm"), t.cursorX, t.cursorY, 6, FPS);
      // Shortly after, since the recording trails the browser slightly.
      const color = colors[Math.round((t.cursorSec + 0.3) * FPS)];
      assert.ok(color && near(color, TARGET_COLORS[step.selector]), `${step.id}: cursor is not on ${step.selector} (sees ${color})`);
    }
  });

  check("two demos made at the same time stay separate", () => {
    const video = ws.path("output/other/final.mp4");
    const track = readAudio(video);
    for (const { id } of OTHER_DEMO.steps) {
      const own = findClip(readAudio(ws.path(`output/other/audio/${id}.mp3`)), track);
      const foreign = findClip(readAudio(ws.path(`output/demo/audio/${id}.mp3`)), track);
      assert.ok(own.match > CLIP_PRESENT, `${id}: its narration is missing (match ${own.match.toFixed(2)})`);
      assert.ok(foreign.match < CLIP_PRESENT, `${id}: has the other demo's narration`);
    }
    assert.equal(clickTimes(video).length, 1);

    const corner = (demo: string) => colorOverTime(ws.path(`output/${demo}/final.mp4`), 20, 20, 10, 1)[0];
    assert.ok(near(corner("other"), [0, 255, 0]), `other: background is ${corner("other")}`);
    assert.ok(near(corner("demo"), [43, 46, 54]), `demo: background is ${corner("demo")}`);
  });
});

describe("safeguards", () => {
  const threeSteps = (label: string) => ({
    steps: ["one", "two", "three"].map((id) => ({
      id,
      action: "wait",
      narration: `${label} ${id}`,
    })),
  });

  test("a narration run that fails part-way leaves the previous one intact", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const snapshot = () =>
      ["audio/one.mp3", "audio/two.mp3", "audio/three.mp3", "timing.json"].map((f) =>
        fs.readFileSync(ws.path("output/demo", f)).toString("base64")
      );

    ws.write("steps/demo.json", threeSteps("first"));
    const first = await ws.run("tts", ["steps/demo.json"]);
    assert.equal(first.code, 0, first.output);
    const original = snapshot();

    ws.write("steps/demo.json", threeSteps("second"));
    const failedRun = await ws.run("tts", ["steps/demo.json"], { FAKE_TTS_FAIL_ON: "3" });
    assert.notEqual(failedRun.code, 0);
    assert.match(failedRun.output, /429/);
    assert.deepEqual(snapshot(), original);

    const retry = await ws.run("tts", ["steps/demo.json"]);
    assert.equal(retry.code, 0, retry.output);
    snapshot().forEach((file, i) => assert.notEqual(file, original[i]));
  });

  test("capture refuses a step list edited after its narration was made", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    ws.write("config/staging.json", { baseUrl: "http://127.0.0.1", viewport: VIEWPORT });
    ws.write("output/demo/timing.json", { steps: [] });
    ws.write("steps/demo.json", threeSteps("edited"));
    fs.utimesSync(ws.path("output/demo/timing.json"), 1000, 1000);
    const { code, output } = await ws.run("capture", ["steps/demo.json"]);
    assert.notEqual(code, 0);
    assert.match(output, /has been modified since/);
  });

  test("render refuses footage recorded before the current narration", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    ws.write("output/demo/raw-capture.webm", "");
    ws.write("output/demo/timing.json", { steps: [] });
    fs.utimesSync(ws.path("output/demo/raw-capture.webm"), 1000, 1000);
    const { code, output } = await ws.run("render", ["steps/demo.json"]);
    assert.notEqual(code, 0);
    assert.match(output, /is newer than output\/demo\/raw-capture\.webm/);
  });

  test("render names the missing file for a demo that was never captured", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const { code, output } = await ws.run("render", ["steps/demo.json"]);
    assert.notEqual(code, 0);
    assert.match(output, /output\/demo\/timing\.json not found/);
  });
});
