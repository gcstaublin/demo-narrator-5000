/**
 * Runs the real pipeline (tts -> capture -> render) against test/page.html
 * with stand-in narration, then measures the finished video itself. Sync is
 * judged from its picture and soundtrack rather than from timing.json, since
 * a bug in the pipeline can make timing.json wrong too.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { scheduleCaption, splitCaption } from "../remotion/src/captions";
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
    captions: true,
  },
  steps: [
    { id: "open", action: "goto", path: "/", narration: "Other narration for open" },
    { id: "start", action: "click", selector: "#start", narration: `Other narration for start. ${"It goes on for far too long to fit on one line. ".repeat(6)}` },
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
      if (script === "capture") {
        // Compared exactly, as Linux's bash does when render checks this.
        // macOS's bash only looks at whole seconds, which would hide it.
        const dir = `output/${path.basename(args[0], ".json")}`;
        const modified = (file: string) => fs.statSync(ws.path(dir, file), { bigint: true }).mtimeNs;
        assert.ok(
          modified("raw-capture.webm") > modified("timing.json"),
          `${dir}: the new recording looks older than its timing, so render could refuse it`
        );
      }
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
      const { atSec, match } = findClip(readAudio(ws.clip("demo", step.id)), track);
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

  check("captions appear below the footage without covering it", () => {
    const video = ws.path("output/other/final.mp4");
    const at = (bottom: number) =>
      colorOverTime(video, 960 * RENDER_SCALE, (1080 - bottom) * RENDER_SCALE, 10, FPS);
    // The background is green; the footage starts PADDING above the bottom.
    const margin = at(PADDING / 2);
    const footageEdge = at(PADDING + 14);
    for (const s of ws.timing("other").steps) {
      const frame = Math.round((s.actualStartSec + 0.5) * FPS);
      assert.ok(!near(margin[frame], [0, 255, 0]), `${s.id}: no caption in the margin`);
    }
    assert.ok(near(margin.at(-1)!, [0, 255, 0]), "the last caption never goes away");
    // The page is white or grey here, and captions are dark.
    footageEdge.forEach((color, frame) => {
      assert.ok(Math.min(...color) > 90, `footage is covered at ${(frame / FPS).toFixed(1)}s (${color})`);
    });
  });

  check("two demos made at the same time stay separate", () => {
    const video = ws.path("output/other/final.mp4");
    const track = readAudio(video);
    for (const { id } of OTHER_DEMO.steps) {
      const own = findClip(readAudio(ws.clip("other", id)), track);
      const foreign = findClip(readAudio(ws.clip("demo", id)), track);
      assert.ok(own.match > CLIP_PRESENT, `${id}: its narration is missing (match ${own.match.toFixed(2)})`);
      assert.ok(foreign.match < CLIP_PRESENT, `${id}: has the other demo's narration`);
    }
    assert.equal(clickTimes(video).length, 1);

    const corner = (demo: string) => colorOverTime(ws.path(`output/${demo}/final.mp4`), 20, 20, 10, 1)[0];
    assert.ok(near(corner("other"), [0, 255, 0]), `other: background is ${corner("other")}`);
    assert.ok(near(corner("demo"), [43, 46, 54]), `demo: background is ${corner("demo")}`);
  });
});

describe("captions", () => {
  // Every character 10 wide, so a line holds at most 40 of them.
  const split = (text: string) => splitCaption(text, 400, (line) => line.length * 10);

  test("long narration becomes several short lines with nothing lost", () => {
    const text =
      "First, open the settings page from the menu. Then choose the account you want to change, " +
      "check that every detail is right, and save it. Done.";
    const lines = split(text);
    assert.equal(lines.join(" "), text);
    assert.equal(split(text.replaceAll(" ", " \n")).join(" "), text);
    for (const line of lines) assert.ok(line.length <= 40, `too long: ${line}`);
    assert.deepEqual(split("Short enough."), ["Short enough."]);
    assert.deepEqual(split("One. Two. Three."), ["One. Two. Three."]);
  });

  test("lines end with sentences, and long ones divide without a stray last word", () => {
    assert.deepEqual(split("Open the settings page first. Then save your changes."), [
      "Open the settings page first.",
      "Then save your changes.",
    ]);
    const [first, second, ...rest] = split("This one sentence is only just too long now");
    assert.deepEqual(rest, []);
    assert.ok(Math.abs(first.length - second.length) < 10, `uneven: "${first}" / "${second}"`);
  });

  test("text with no spaces to break at still fits", () => {
    for (const text of ["https://example.com/" + "a".repeat(90), "設定".repeat(50)]) {
      const lines = split(text);
      assert.equal(lines.join(""), text);
      for (const line of lines) assert.ok(line.length <= 40, `too long: ${line}`);
    }
  });

  test("spacing stays exactly as it is in the narration", () => {
    const address = "Open example.com/search?q=shoes to begin.";
    assert.deepEqual(splitCaption(address, 1000, (line) => line.length * 10), [address]);
    assert.deepEqual(split("Go to example.com/search?q=shoes&sort=price now."), [
      "Go to",
      "example.com/search?q=shoes&sort=price",
      "now.",
    ]);
    assert.deepEqual(split("設定を開きます。「保存！」を押します。"), ["設定を開きます。「保存！」を押します。"]);
    assert.deepEqual(split("設定を開いて、必要な項目をすべて確認してください。次に保存ボタンを押して、画面を閉じます。"), [
      "設定を開いて、必要な項目をすべて確認してください。",
      "次に保存ボタンを押して、画面を閉じます。",
    ]);
  });

  test("lines follow each other through the narration", () => {
    const shown = scheduleCaption(["a".repeat(30), "b".repeat(10)], 120, 12);
    assert.deepEqual(shown.map((s) => [s.from, s.durationInFrames]), [[0, 90], [90, 42]]);
  });
});

describe("typing", () => {
  type Change = { id: string; value: string; at: number };
  const LONG = "A long value that would drag at normal speed. ".repeat(6).trim();
  const NARRATION_SEC = 5;
  const FILLS: Record<string, string> = {
    prefilled: "new text",
    plain: "Jane Doe 👩‍👩‍👧",
    long: LONG,
    narrated: LONG,
    lines: "one\ntwo",
    number: "-12.5",
    date: "2026-12-26",
    late: "ready",
    rich: "new",
    opener: "Lisbon",
    emptied: "",
    stolen: "lost",
    password: "test-secret",
    redrawn: "4!!!!",
    phone: "5551234567",
  };
  let output: string;
  let changes: Change[];
  const shown = (id: string) => changes.filter((c) => c.id === id).map((c) => c.value);
  const seconds = (id: string) => {
    const times = changes.filter((c) => c.id === id).map((c) => c.at);
    return (times[times.length - 1] - times[0]) / 1000;
  };

  before(async () => {
    const ws = new Workspace();
    const server = await startServer(0, "typing.html");
    try {
      const fills = Object.entries(FILLS).map(([id, value]) => ({ id, action: "fill", selector: `#${id}`, value }));
      const steps = [{ id: "open", action: "goto" }, ...fills, { id: "end", action: "click", selector: "#end" }, { id: "settle", action: "wait" }];
      ws.write("config/test.json", { baseUrl: server.baseUrl, viewport: VIEWPORT });
      ws.write("steps/typing.json", { meta: { env: "test" }, steps });
      // As tts would write it: every step silent but one.
      ws.write("output/typing/timing.json", {
        steps: steps.map(({ id }) => ({ id, startSec: 0, durationSec: id === "narrated" ? NARRATION_SEC : 0 })),
      });
      const result = await ws.run("capture", ["steps/typing.json"]);
      output = result.output;
      assert.equal(result.code, 0, output);
      assert.equal(server.reports.length, 1, "the page never reported back");
      changes = server.reports[0];
    } finally {
      server.close();
      ws.remove();
    }
  });

  test("text appears one character at a time, at a readable speed", () => {
    assert.deepEqual(shown("prefilled").at(-1), "new text");
    const steps = shown("plain");
    assert.equal(steps.at(-1), FILLS.plain);
    assert.equal(steps[0], "J");
    // A busy machine may merge a few characters, but not most of them.
    assert.ok(steps.length >= 7, `only ${steps.length} changes seen: ${steps}`);
    assert.ok(!steps.some((v) => v.endsWith("👩")), "an emoji was typed in pieces");
    const sec = seconds("plain");
    assert.ok(sec > 0.55 && sec < 1.3, `took ${sec.toFixed(2)}s`);
  });

  test("long text is sped up to 3 seconds, or to the narration if longer", () => {
    for (const [id, expected] of [["long", 3], ["narrated", NARRATION_SEC]] as const) {
      assert.equal(shown(id).at(-1), LONG);
      const sec = seconds(id);
      assert.ok(Math.abs(sec - expected) < 0.5, `${id}: took ${sec.toFixed(2)}s, expected about ${expected}s`);
    }
  });

  test("the finished text stays up before the next step", () => {
    const last = changes.filter((c) => c.id === "long").at(-1)!;
    const next = changes.find((c) => c.id === "narrated")!;
    assert.ok(next.at - last.at > 250, `only ${Math.round(next.at - last.at)}ms`);
  });

  test("existing text is replaced without the field ever being empty", () => {
    assert.equal(shown("prefilled")[0], "n");
    assert.equal(shown("number").at(-1), "-12.5");
    assert.ok(!shown("number").includes(""));
    assert.equal(shown("rich").at(-1), "new");
    assert.deepEqual(shown("emptied"), [""]);
  });

  test("fields that aren't plain text boxes still get their value", () => {
    assert.equal(shown("lines").at(-1), "one\ntwo");
    assert.deepEqual(shown("submitted"), []);
    assert.deepEqual(shown("date"), ["2026-12-26"]);
    assert.equal(shown("late").at(-1), "ready");
    assert.equal(shown("overlay").at(-1), "Lisbon");
  });

  test("a password never spills into another field when focus moves", () => {
    assert.deepEqual(shown("visible"), []);
    assert.equal(shown("password").at(-1), "test-secret");
    assert.ok(shown("password").length > 2, "it wasn't typed visibly before that");
  });

  test("missing symbols are reported, but not punctuation the field added", () => {
    assert.deepEqual(shown("redrawn"), ["4"]);
    assert.match(output, /redrawn: the field doesn't contain exactly what was typed/);
    assert.equal(shown("phone").at(-1), "(555) 123-4567");
    assert.doesNotMatch(output, /(phone|password): the field/);
  });

  test("text that ends up in the wrong place is reported", () => {
    assert.match(output, /stolen: the field doesn't contain exactly what was typed/);
    assert.doesNotMatch(output, /(prefilled|plain|long|narrated|lines|number|late|rich|emptied): the field/);
  });
});

describe("narration reuse", () => {
  type Line = [id: string, narration: string];

  /** Runs tts on these lines; returns the text of each request it paid for. */
  async function narrate(ws: Workspace, lines: Line[], voice = "alloy", env = {}) {
    ws.write("steps/demo.json", {
      meta: { voice },
      steps: lines.map(([id, narration]) => ({ id, action: "wait", narration })),
    });
    ws.write("requests.log", "");
    const result = await ws.run("tts", ["steps/demo.json"], {
      FAKE_TTS_LOG: ws.path("requests.log"),
      ...env,
    });
    const requests = fs.readFileSync(ws.path("requests.log"), "utf-8").split("\n").filter(Boolean);
    return { ...result, requests };
  }

  test("only new or edited lines are generated, or all of them for a new voice", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const expectRequests = async (lines: Line[], voice: string, expected: string[], why: string) => {
      const { code, output, requests } = await narrate(ws, lines, voice);
      assert.equal(code, 0, output);
      assert.deepEqual(requests, expected, why);
      const steps = ws.timing("demo").steps;
      assert.deepEqual(steps.map((s: any) => [s.id, s.narration]), lines);
      for (const s of steps) assert.ok(fs.existsSync(ws.path(s.audioFile)), `${s.id}: clip missing`);
    };

    const lines: Line[] = [["s1", "Alpha"], ["s2", "Bravo"], ["s3", "Charlie"]];
    await expectRequests(lines, "alloy", ["Alpha", "Bravo", "Charlie"], "first run");
    await expectRequests(lines, "alloy", [], "nothing changed");
    const bravo = ws.clip("demo", "s2");
    const edited: Line[] = [["s1", "Alpha"], ["s2", "Bravo!"], ["s3", "Charlie"]];
    await expectRequests(edited, "alloy", ["Bravo!"], "one line edited");
    assert.notEqual(ws.clip("demo", "s2"), bravo);
    // A step added in the middle, renumbering the ones after it, whose line
    // is also a repeat of another.
    const inserted: Line[] = [["s1", "Alpha"], ["s2", "Alpha"], ["s3", "Bravo!"], ["s4", "Charlie"]];
    await expectRequests(inserted, "alloy", [], "steps renumbered");
    await expectRequests(lines, "nova", ["Alpha", "Bravo", "Charlie"], "voice changed");
  });

  test("a run that fails part-way keeps the previous narration and what it paid for", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const lines = (label: string): Line[] => ["one", "two", "three"].map((id) => [id, `${label} ${id}`]);
    const first = await narrate(ws, lines("first"));
    assert.equal(first.code, 0, first.output);
    const before = ws.timing("demo");
    const files: string[] = before.steps.map((s: any) => ws.path(s.audioFile));
    const contents = files.map((f) => fs.readFileSync(f));

    const failedRun = await narrate(ws, lines("second"), "alloy", { FAKE_TTS_FAIL_ON: "3" });
    assert.notEqual(failedRun.code, 0);
    assert.match(failedRun.output, /429/);
    assert.deepEqual(ws.timing("demo"), before);
    files.forEach((f, i) => assert.ok(contents[i].equals(fs.readFileSync(f)), `${f} changed`));

    const retry = await narrate(ws, lines("second"));
    assert.equal(retry.code, 0, retry.output);
    assert.deepEqual(retry.requests, ["second three"]);
  });

  test("a fresh take is never rendered with the old take's timing", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const first = await narrate(ws, [["s1", "Alpha"], ["s2", "Bravo"]]);
    assert.equal(first.code, 0, first.output);
    ws.write("output/demo/raw-capture.webm", "");

    fs.rmSync(ws.clip("demo", "s1"));
    const edited: Line[] = [["s1", "Alpha"], ["s2", "Bravo!"]];
    const failedRun = await narrate(ws, edited, "alloy", { FAKE_TTS_FAIL_ON: "2" });
    assert.notEqual(failedRun.code, 0);
    assert.deepEqual(failedRun.requests, ["Alpha"]);
    const render = await ws.run("render", ["steps/demo.json"]);
    assert.notEqual(render.code, 0);
    assert.match(render.output, /timing\.json not found/);

    const retry = await narrate(ws, edited);
    assert.equal(retry.code, 0, retry.output);
    assert.deepEqual(retry.requests, ["Bravo!"]);
  });

  test("an unplayable clip is reported and not kept for reuse", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const bad = await narrate(ws, [["s1", "Alpha"]], "alloy", { FAKE_TTS_EMPTY: "1" });
    assert.notEqual(bad.code, 0);
    assert.ok(!fs.existsSync(ws.path("output/demo/timing.json")));
    const retry = await narrate(ws, [["s1", "Alpha"]]);
    assert.equal(retry.code, 0, retry.output);
    assert.deepEqual(retry.requests, ["Alpha"]);
  });
});

describe("safeguards", () => {
  test("capture refuses a step list edited after its narration was made", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    ws.write("config/staging.json", { baseUrl: "http://127.0.0.1", viewport: VIEWPORT });
    ws.write("output/demo/timing.json", { steps: [] });
    ws.write("steps/demo.json", { steps: [] });
    fs.utimesSync(ws.path("output/demo/timing.json"), 1000, 1000);
    const { code, output } = await ws.run("capture", ["steps/demo.json"]);
    assert.notEqual(code, 0);
    assert.match(output, /has been modified since/);
  });

  test("capture saves its own recording, not one a failed run left behind", async (t) => {
    const ws = new Workspace();
    const server = await startServer(0);
    t.after(() => {
      server.close();
      ws.remove();
    });
    ws.write("config/test.json", { baseUrl: server.baseUrl, viewport: VIEWPORT });
    ws.write("steps/demo.json", { meta: { env: "test" }, steps: [{ id: "open", action: "goto", path: "/" }] });
    // Listed before any name Playwright picks.
    ws.write("output/demo/video-tmp/0.webm", "leftover");
    const { code, output } = await ws.run("capture", ["steps/demo.json"]);
    assert.equal(code, 0, output);
    const saved = ws.path("output/demo/raw-capture.webm");
    assert.notEqual(fs.readFileSync(saved, "latin1"), "leftover", "saved the leftover recording");
    const lastColor = colorOverTime(saved, VIEWPORT.width - 100, 300, 10, FPS).at(-1);
    assert.ok(lastColor && near(lastColor, [128, 128, 128]), `recording does not show the page (sees ${lastColor})`);
    assert.ok(!fs.existsSync(ws.path("output/demo/video-tmp")), "leftovers were not cleaned up");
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
