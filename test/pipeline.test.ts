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
import { musicGapDb, musicVolume } from "../scripts/music";
import { wordsWrong } from "../scripts/wording";
import { AUDIO_RATE, type Rgb, Workspace, colorOverTime, findClip, readAudio, startServer, writeImage, writeNoise, writeNumberedFootage } from "./helpers";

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
    musicPath: "assets/soft.wav",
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
  let louderGain: number;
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
    // Much softer than the narration, so a fixed volume would leave it too quiet.
    // The loud part comes after the video has ended, so it mustn't count.
    writeNoise(ws.path("assets/soft.wav"), [0.2, 60], [0.95, 60]);
    const musicGain = () => JSON.parse(fs.readFileSync(ws.path("output/other/render-props.json"), "utf-8")).musicGain;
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
      // Changed after capture, to show that this only takes a new render.
      const trial = args.includes("--frames=0-1");
      if (trial) ws.write("steps/other.json", { ...OTHER_DEMO, meta: { ...OTHER_DEMO.meta, musicVolume: "louder" } });
      const { code, output } = await ws.run(script, args);
      assert.equal(code, 0, `npm run ${script} ${args.join(" ")} failed:\n${output.slice(-3000)}`);
      if (trial) {
        louderGain = musicGain();
        ws.write("steps/other.json", OTHER_DEMO);
      }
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

  check("music plays the set distance below the narration", () => {
    const level = (samples: Float32Array) =>
      10 * Math.log10(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
    const last = ws.timing("other").steps.at(-1);
    const track = readAudio(ws.path("output/other/final.mp4"));
    // Only music is left once the last clip has ended.
    const afterVoice = track.subarray(Math.ceil((last.actualStartSec + last.durationSec + 0.2) * AUDIO_RATE));
    assert.ok(afterVoice.length > AUDIO_RATE / 2, "too little music left to measure");
    const gap = level(readAudio(ws.path(last.audioFile))) - level(afterVoice);
    assert.ok(Math.abs(gap - 20) < 1.5, `music is ${gap.toFixed(1)} dB below the narration, not 20`);

    const { musicGain } = JSON.parse(fs.readFileSync(ws.path("output/other/render-props.json"), "utf-8"));
    const change = 20 * Math.log10(louderGain / musicGain);
    assert.ok(Math.abs(change - 6) < 0.1, `"louder" raised it by ${change.toFixed(1)} dB, not 6`);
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

describe("music volume", () => {
  test("loud and soft tracks end up equally loud, but are never boosted", (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const noise = (name: string, amplitude: number, seconds = 3) => {
      writeNoise(ws.path(name), [amplitude, seconds]);
      return ws.path(name);
    };
    const voice = [noise("voice1.wav", 0.5), noise("voice2.wav", 0.5)];
    const near = (actual: number, expected: number, what: string) =>
      assert.ok(Math.abs(actual / expected - 1) < 0.05, `${what}: ${actual}, not ${expected}`);
    // A track as loud as the voice needs a tenth of its volume to be 20 dB
    // below it, one half as loud needs twice that, and so on.
    near(musicVolume(noise("same.wav", 0.5), voice, 20, 3), 0.1, "same loudness");
    near(musicVolume(noise("soft.wav", 0.25), voice, 20, 3), 0.2, "softer track");
    near(musicVolume(noise("same2.wav", 0.5), voice, 26, 3), 0.05, "bigger gap");
    assert.equal(musicVolume(noise("faint.wav", 0.01), voice, 20, 3), 1);
    assert.equal(musicVolume(noise("silent.wav", 0), voice, 20, 3), 0);
    // Nothing to measure against, so a typical voice stands in.
    const typical = musicVolume(ws.path("same.wav"), [], 20, 3);
    assert.ok(typical > 0 && typical < 0.5, `without narration: ${typical}`);
    assert.equal(musicVolume(ws.path("same.wav"), [noise("short.wav", 0.5, 0.1)], 20, 3), typical);
  });

  test("only the part of the track that the video plays counts", (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const [voice, softStart, loudStart] = ["voice.wav", "soft-start.wav", "loud-start.wav"].map((f) => ws.path(f));
    writeNoise(voice, [0.5, 3]);
    writeNoise(softStart, [0.25, 5], [0.9, 20]);
    writeNoise(loudStart, [0.5, 5], [0.25, 5]);
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual / expected - 1) < 0.05, `${actual}, not ${expected}`);
    near(musicVolume(softStart, [voice], 20, 5), 0.2);
    near(musicVolume(loudStart, [voice], 20, 5), 0.1);
    // Playing 15s of a 10s track repeats its loud start, so that counts twice.
    const once = musicVolume(loudStart, [voice], 20, 10);
    const repeated = musicVolume(loudStart, [voice], 20, 15);
    assert.ok(repeated < once * 0.98, `repeating it: ${repeated}, once: ${once}`);
  });

  test("the setting takes a name or a number, and rejects anything else", () => {
    assert.deepEqual([undefined, null, "standard", "quieter", "louder", 30, 0].map(musicGapDb), [20, 20, 20, 26, 14, 30, 0]);
    for (const bad of ["loud", "", "20", -5, NaN, true, "toString"]) {
      assert.throws(() => musicGapDb(bad), /meta\.musicVolume must be "quieter", "standard", "louder"/, String(bad));
    }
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
    await expectRequests(lines, "marin", ["Alpha", "Bravo", "Charlie"], "voice changed");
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
    assert.match(failedRun.output, /stand-in quota error/);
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

describe("footage frames", () => {
  test("every frame of the video shows the footage from that moment", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const publicDir = "output/demo/public";
    // Each footage frame carries its own number as 10 black or white bars.
    // Playwright's frame rate and a keyframe on every frame are what bring out
    // stale frames most often.
    const footageFps = 25;
    writeNumberedFootage(ws.path(publicDir, "raw-capture.mp4"), VIEWPORT, footageFps, 10);
    writeNoise(ws.path(publicDir, "music-track.mp3"), [0.1, 1]);
    // One second shorter than the video, which adds a second at the end.
    ws.write("output/demo/render-props.json", { viewport: VIEWPORT, padding: PADDING, actualDurationSec: 10 });
    const { code, output } = await ws.runRemotion([
      "render", "remotion/src/index.ts", "DemoVideo", "output/demo/final.mp4",
      "--props=output/demo/render-props.json", `--public-dir=${publicDir}`, `--scale=${RENDER_SCALE}`,
    ]);
    assert.equal(code, 0, output.slice(-3000));

    const barWidth = VIEWPORT.width / 10;
    const bars = Array.from({ length: 10 }, (_, bit) => {
      const { x, y } = toVideo(barWidth * (bit + 0.5), VIEWPORT.height / 4);
      return colorOverTime(ws.path("output/demo/final.mp4"), x, y, 10, FPS);
    });
    const shown = bars[0].map((_, frame) =>
      bars.reduce((number, bar, bit) => number + (bar[frame][0] > 128 ? 2 ** bit : 0), 0)
    );
    assert.equal(shown.length, 11 * FPS);
    // Past its end, the footage holds its last frame.
    const stale = shown.flatMap((number, frame) => {
      const expected = Math.min((frame * footageFps) / FPS, 10 * footageFps - 1);
      return Math.abs(number - expected) > 1.01 ? [`${frame} shows ${number}`] : [];
    });
    assert.deepEqual(stale, [], `${stale.length} frames show the wrong moment`);
  });
});

describe("narration wording", () => {
  test("only differences you could hear count", () => {
    const same = [
      ["Click New Project — top right.", 'click "new project", top right'],
      ["It's the Tool Shop's café.", "Its the Toolshop\u2019s cafe"],
      ["From one to twenty-one, then thirty.", "From 1 to 21, then 30."],
      ["Save 50% & go.", "Save 50 percent and go"],
    ];
    for (const [script, heard] of same) assert.equal(wordsWrong(script, heard), 0, script);
    const different: [string, string, number][] = [
      ["Click the red button.", "Click the button.", 1],
      ["Click the button.", "Sure! Click the button.", 1],
      ["Add two hammers.", "Add three hammers.", 1],
      ["Sign in now.", "Now sign in.", 2],
      ["Sign in.", "", 2],
      ["Twenty zero", "Twenty", 1],
    ];
    for (const [script, heard, wrong] of different) assert.equal(wordsWrong(script, heard), wrong, script);
  });

  const narrate = async (ws: Workspace, voice: string, heard: string[]) => {
    ws.write("steps/demo.json", {
      meta: { voice },
      steps: [{ id: "s1", action: "wait", narration: "Click the red button" }],
    });
    ws.write("requests.log", "");
    const result = await ws.run("tts", ["steps/demo.json"], {
      FAKE_TTS_LOG: ws.path("requests.log"),
      FAKE_TTS_HEARD: JSON.stringify(heard),
    });
    const takes = fs.readFileSync(ws.path("requests.log"), "utf-8").split("\n").filter(Boolean).length;
    return { ...result, takes };
  };
  /** Each stand-in take is longer than the last, so its length identifies it. */
  const takeKept = (ws: Workspace) => Math.round((ws.timing("demo").steps[0].durationSec - 1.2) / 0.5) + 1;

  test("a misread line is read again until it's right", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const { code, output, takes } = await narrate(ws, "marin", ["Click the button"]);
    assert.equal(code, 0, output);
    assert.equal(takes, 2);
    assert.equal(takeKept(ws), 2);
    assert.doesNotMatch(output, /Listen to these/);
    assert.equal(fs.readdirSync(ws.path("output/demo/audio")).length, 1, "a rejected take was left behind");
  });

  test("if no take is right, the closest is kept and pointed out", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const { code, output, takes } = await narrate(ws, "marin", ["Something else", "Click the bed button", "Hello"]);
    assert.equal(code, 0, output);
    assert.equal(takes, 3);
    assert.equal(takeKept(ws), 2);
    assert.match(output, /Listen to these[\s\S]*s1: [\s\S]*heard: +"Click the bed button"/);
    const clip = path.basename(ws.clip("demo", "s1"));
    assert.deepEqual(
      fs.readdirSync(ws.path("output/demo/audio")).sort(),
      [clip.replace(".mp3", ".heard.txt"), clip],
      "a rejected take was left behind"
    );
  });

  test("the reminder about a doubtful clip repeats until it's dealt with", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const line = { action: "wait", narration: "Click the red button" };
    // The repeated line shares a clip, so it should be listed only once.
    const steps = [{ id: "s1", ...line }, { id: "again", ...line }, { id: "s2", action: "wait", narration: "Then save" }];
    ws.write("steps/demo.json", { meta: { voice: "marin" }, steps });
    const run = (env = {}) => ws.run("tts", ["steps/demo.json"], env);
    const reminders = (output: string) => output.match(/heard: +"Click the bed button"/g)?.length ?? 0;
    const misheard = JSON.stringify(Array(3).fill("Click the bed button"));

    const failedRun = await run({ FAKE_TTS_HEARD: misheard, FAKE_TTS_FAIL_ON: "4" });
    assert.notEqual(failedRun.code, 0);
    for (const why of ["the retry", "a run that reuses everything"]) {
      const { code, output } = await run();
      assert.equal(code, 0, output);
      assert.equal(reminders(output), 1, why);
    }

    const clip = ws.clip("demo", "s1");
    const note = clip.replace(".mp3", ".heard.txt");
    fs.rmSync(clip);
    const fresh = await run();
    assert.equal(fresh.code, 0, fresh.output);
    assert.equal(reminders(fresh.output), 0, "a new take that's right");
    assert.ok(!fs.existsSync(note), "the old take's note was kept");

    fs.rmSync(clip);
    assert.equal(reminders((await run({ FAKE_TTS_HEARD: misheard })).output), 1, "misread again");
    fs.rmSync(note);
    assert.equal(reminders((await run()).output), 0, "note deleted after listening");
  });

  test("a voice that isn't available is refused before anything is paid for", async (t) => {
    const ws = new Workspace();
    t.after(() => ws.remove());
    const { code, output, takes } = await narrate(ws, "nova", []);
    assert.notEqual(code, 0);
    assert.match(output, /"nova" isn't available.*marin/);
    assert.equal(takes, 0);
    const preview = await ws.run("preview", ["steps/demo.json"]);
    assert.match(preview.output, /"nova" isn't available/);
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

describe("rehearsal", () => {
  const LOGIN = "auth/test.storageState.json";
  let ws: Workspace;
  let server: Awaited<ReturnType<typeof startServer>>;
  const open = { id: "open", action: "goto", path: "/" };
  const config = (extra = {}) => ({ baseUrl: server.baseUrl, testSite: true, viewport: VIEWPORT, ...extra });

  before(async () => {
    server = await startServer(0, "check.html");
    ws = new Workspace();
  });
  after(() => {
    server.close();
    ws.remove();
  });

  /** Rehearses these steps; also returns the buttons that were really pressed. */
  async function rehearse(steps: unknown[], { args = [] as string[], settings = {}, script = "check" } = {}) {
    ws.write("config/test.json", config(settings));
    ws.write("steps/demo.json", { meta: { env: "test" }, steps });
    server.reports.length = 0;
    const result = await ws.run(script, ["steps/demo.json", ...args]);
    return { ...result, pressed: [...server.reports] };
  }

  test("a working step list passes, and leaves the demo's files alone", async () => {
    ws.write("output/demo/timing.json", "old timing");
    ws.write("output/demo/final.mp4", "old video");
    const { code, output, pressed } = await rehearse([
      { ...open, expect: "#title" },
      { id: "late", action: "click", selector: "#late", expect: 'text="Late worked"' },
      { id: "name", action: "fill", selector: "#full-name", value: "Jane Doe" },
      { id: "size", action: "select", selector: "#size", value: "l" },
      { id: "cart", action: "click", selector: '[data-test="open-cart"]' },
    ]);
    assert.equal(code, 0, output);
    assert.match(output, /PASSED: all 5 steps/);
    assert.match(output, /only known not to fail: cart/);
    assert.deepEqual(pressed, ["Late", "Open cart"]);
    assert.equal(fs.readFileSync(ws.path("output/demo/timing.json"), "utf-8"), "old timing");
    assert.equal(fs.readFileSync(ws.path("output/demo/final.mp4"), "utf-8"), "old video");
    fs.rmSync(ws.path("output/demo"), { recursive: true });
  });

  test("a selector that matches several things is refused, and nothing is clicked", async () => {
    const { code, output, pressed } = await rehearse([open, { id: "add", action: "click", selector: "text=Add" }]);
    assert.equal(code, 1);
    assert.match(output, /FAILED at add: text=Add matches 2 things/);
    assert.deepEqual(pressed, []);
  });

  test("a click that does nothing is caught, in the rehearsal and the recording", async () => {
    const steps = [open, { id: "next", action: "click", selector: "#twice", expect: 'text="Next worked"', timeoutMs: 1000 }];
    for (const script of ["check", "capture"]) {
      const { code, output, pressed } = await rehearse(steps, { script });
      assert.notEqual(code, 0, script);
      assert.match(output, /what it should lead to never appeared/, script);
      assert.deepEqual(pressed, ["Next"], script);
    }
    const twice = await rehearse([open, { id: "first", action: "click", selector: "#twice" }, { ...steps[1] }]);
    assert.equal(twice.code, 0, twice.output);
  });

  test("an expectation that was already met proves nothing", async () => {
    const { code, output, pressed } = await rehearse([open, { id: "cart", action: "click", selector: "#open", expect: "#title" }]);
    assert.equal(code, 1);
    assert.match(output, /already on screen beforehand/);
    assert.deepEqual(pressed, []);
  });

  test("steps that change something wait for permission, step by step", async () => {
    const order = { id: "order", action: "click", selector: "#order", expect: 'text="Ordered"' };
    for (const step of [order, { ...order, makesChanges: true }]) {
      const { code, output, pressed } = await rehearse([open, step]);
      assert.equal(code, 2, output);
      assert.match(output, /STOPPED before order: .*--allow order/s);
      assert.deepEqual(pressed, []);
    }
    const remove = { id: "remove", action: "click", selector: "#remove" };
    const icon = { id: "icon", action: "click", selector: "#trash-icon" };
    for (const step of [remove, icon]) {
      const { code, output, pressed } = await rehearse([open, step]);
      assert.equal(code, 2, output);
      assert.deepEqual(pressed, []);
    }
    const marked = { id: "cart", action: "click", selector: "#open", makesChanges: true };
    const other = await rehearse([open, { ...order, makesChanges: true }, marked], { args: ["--allow", "order"] });
    assert.equal(other.code, 2, other.output);
    assert.match(other.output, /STOPPED before cart.*do these once more: order/s);
    assert.deepEqual(other.pressed, ["Place order"]);

    const harmless = await rehearse([open, { ...order, makesChanges: false }]);
    assert.equal(harmless.code, 0, harmless.output);
  });

  test("it only runs on a site marked as a test site, and stops on leaving it", async () => {
    for (const testSite of [undefined, false, "false"]) {
      const { code, output } = await rehearse([open], { settings: { testSite } });
      assert.equal(code, 1);
      assert.match(output, /Not rehearsing on/);
      assert.doesNotMatch(output, /1\/1/);
    }
    const left = await rehearse([
      open,
      { id: "leave", action: "click", selector: "#leave" },
      { id: "cart", action: "click", selector: "#open" },
    ]);
    assert.equal(left.code, 1);
    assert.match(left.output, /FAILED at (leave|cart): the browser was taken to localhost/);
    assert.deepEqual(left.pressed, ["Partner site"]);
    const moving = await rehearse([{ ...open, path: "/moving" }, { id: "cart", action: "click", selector: "#open" }]);
    assert.equal(moving.code, 1);
    assert.match(moving.output, /FAILED at cart: the browser was taken to localhost/);
    assert.deepEqual(moving.pressed, []);
  });

  test("a missing or expired login is named as the reason", async () => {
    const settings = { storageStatePath: LOGIN };
    const steps = [{ ...open, path: "/private" }];
    const saved = (login: string) => ({ cookies: [], origins: [{ origin: server.baseUrl, localStorage: [{ name: "login", value: login }] }] });
    const missing = await rehearse(steps, { settings });
    assert.equal(missing.code, 1);
    assert.match(missing.output, /capture-login\.ts --env test/);
    ws.write(LOGIN, saved("expired"));
    const expired = await rehearse(steps, { settings });
    assert.equal(expired.code, 1);
    assert.match(expired.output, /saved login has expired.*capture-login\.ts --env test/s);
    ws.write(LOGIN, saved("good"));
    // Has a password field of its own, so expect says which page it is.
    const good = await rehearse([{ ...steps[0], expect: 'text="Shop"' }], { settings });
    assert.equal(good.code, 0, good.output);
  });

  test("what's typed is never printed, even when typing fails", async () => {
    const value = "test-secret-value";
    const typed = { id: "secret", action: "fill", selector: "#secret", value };
    const worked = await rehearse([open, typed], { args: ["--page"] });
    assert.equal(worked.code, 0, worked.output);
    assert.match(worked.output, /password field "Secret"/);
    assert.match(worked.output, /textbox ""\n +#notes/);
    // Set in one go, so Playwright's own error quotes all of it.
    const failed = await rehearse([open, { ...typed, selector: "#date" }]);
    assert.equal(failed.code, 1);
    for (const { output } of [worked, failed]) {
      assert.ok(!output.includes(value), output);
      assert.doesNotMatch(output, /typed-notes/);
    }
  });

  test("each suggested selector finds the right thing, sturdiest kind first", async () => {
    const { code, output } = await rehearse([open], { args: ["--page"] });
    assert.equal(code, 0, output);
    const suggestions = [...output.matchAll(/^  (\S.*)\n      (.+)$/gm)].map((m) => [m[1], m[2]]);
    const forItem = (name: string) => suggestions.filter(([item]) => item === name).map(([, selector]) => selector);
    assert.deepEqual(forItem('button "Open cart"'), ['[data-test="open-cart"]']);
    assert.deepEqual(forItem('button "Ask"'), ["#ask"]);
    assert.deepEqual(forItem('button "Help"'), ['role=button[name="Help"]']);
    assert.deepEqual(forItem('text field "Full name"'), ["#full-name"]);
    const adds = forItem('button "Add"');
    assert.equal(adds.length, 2);
    for (const [i, row] of ["row-hat", "row-coat"].entries()) {
      assert.ok(adds[i].startsWith(`[data-test="${row}"] >`), adds[i]);
      assert.match(adds[i], /fragile: depends on position/);
    }
    assert.match(output, /options: "s" \(Small\), "l" \(Large\)/);
  });

  test("browser pop-ups are pointed out", async () => {
    const { code, output } = await rehearse([open, { id: "ask", action: "click", selector: "#ask", expect: 'text="No"' }]);
    assert.equal(code, 0, output);
    assert.match(output, /WARNING: a browser pop-up \("Really\?"\) was answered with Cancel/);
  });

  test("it goes no slower than the recording, so both fail on the same step", async () => {
    const steps = [{ ...open, path: "/eager" }, { id: "eager", action: "click", selector: "#eager", expect: 'text="Eager worked"', timeoutMs: 1000 }];
    // As tts would write it for steps without narration.
    ws.write("output/demo/timing.json", { steps: steps.map(({ id }) => ({ id, startSec: 0, durationSec: 0 })) });
    fs.utimesSync(ws.path("output/demo/timing.json"), new Date(), new Date(Date.now() + 60_000));
    for (const script of ["check", "capture"]) {
      const { code, output, pressed } = await rehearse(steps, { script });
      assert.equal(code, 1, `${script}: ${output}`);
      assert.match(output, /what it should lead to never appeared/, script);
      assert.deepEqual(pressed, ["Eager"], script);
    }
    fs.rmSync(ws.path("output/demo"), { recursive: true });
  });

  test("leaving a page with unsaved changes works, as in the recording", async () => {
    const { code, output } = await rehearse([
      { ...open, path: "/unsaved" },
      { id: "name", action: "fill", selector: "#full-name", value: "Jane" },
      { ...open, id: "home", expect: "#title" },
    ]);
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /WARNING/);
  });

  test("something that never appears is counted as a warning", async () => {
    const { code, output } = await rehearse([open, { id: "ghost", action: "waitFor", selector: "#ghost", timeoutMs: 300 }]);
    assert.equal(code, 0, output);
    assert.match(output, /WARNING: waitFor timed out.*with 1 warning/s);
  });

  test("mistakes in the file are listed without opening the site", async () => {
    const { code, output } = await rehearse([
      { id: "a", action: "click" },
      { id: "a", action: "press", selector: "#x" },
      { id: "b", action: "click", selector: "#order", makeChanges: true },
    ]);
    assert.equal(code, 1);
    for (const problem of [/a: click needs "selector"/, /two steps have this id/, /unknown action "press"/, /unknown setting "makeChanges"/, /first step must be a goto/]) {
      assert.match(output, problem);
    }
  });

  test("the example step list is valid", async () => {
    const { steps } = JSON.parse(fs.readFileSync("steps/example-flow.json", "utf-8"));
    const { output } = await rehearse(steps, { settings: { testSite: false } });
    assert.match(output, /Not rehearsing on/);
  });
});
