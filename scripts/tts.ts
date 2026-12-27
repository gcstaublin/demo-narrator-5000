/**
 * Generates narration audio per step, checks that each clip says what the
 * script says, measures its duration, and produces, in output/<step file name>/:
 *   - audio/<hash>.mp3        (one narration clip per distinct line, reused
 *                              by later runs until its text or voice changes)
 *   - audio/<hash>.heard.txt  (only beside a clip that didn't match the
 *                              script: what was heard in it)
 *   - timing.json             (per-step planned times, consumed by
 *                              capture.ts for pacing; capture.ts adds the
 *                              observed times remotion places clips by)
 *
 * Requires OPENAI_API_KEY in .env.
 *
 * NOTE: OpenAI API billing is separate from any ChatGPT subscription plan.
 * If this script fails with a 429/quota or billing error, check
 * platform.openai.com/settings/organization/billing (API billing) — a
 * ChatGPT Plus/Team subscription does NOT fund API usage.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import "dotenv/config";
import { demoPaths } from "./demo-paths";
import { DEFAULT_VOICE, SAMPLE_RATE, SPEECH_VERSION, speak, transcribe, voiceProblem } from "./speech";
import { wordsWrong } from "./wording";

const STEP_FILE = process.argv[2];
if (!STEP_FILE) {
  console.error("Usage: npm run tts -- steps/<file>.json");
  process.exit(1);
}

const apiKey = process.env.OPENAI_API_KEY;
if (!fs.existsSync(".env")) {
  console.error(
    "No .env file found. Run `cp .env.example .env`, then open .env " +
      "(not .env.example) and paste in your real OPENAI_API_KEY."
  );
  process.exit(1);
}
if (!apiKey || apiKey.startsWith("REPLACE_WITH_") || apiKey === "sk-...") {
  console.error(
    "OPENAI_API_KEY in .env is still the placeholder value. Open .env and " +
      "paste in your real key from platform.openai.com/api-keys."
  );
  process.exit(1);
}

// Fallback gap when a step doesn't specify postDelayMs. Must match the same
// fallback in scripts/capture.ts's `extraDelay` — both scripts build a
// per-step time budget independently (this one for the planned schedule, that
// one for how long the browser dwells on-screen).
const DEFAULT_GAP_MS = 400;
// How many times to read a line before settling for the closest take.
const MAX_TAKES = 3;
// How long the intro/outro title cards hold on screen, when shown — see
// meta.introTitle/outroTitle below.
const DEFAULT_CARD_DURATION_SEC = 3;

type Step = {
  id: string;
  action: string;
  narration?: string;
  postDelayMs?: number;
  [key: string]: unknown;
};

type Meta = {
  title?: string;
  // Not read by this script — capture.ts uses it as the default --env when
  // the flag isn't passed on the command line. Declared here only so the
  // Meta type stays the single source of truth for what a step list's meta
  // block can contain.
  env?: string;
  startPath?: string;
  voice?: string;
  viewport?: { width: number; height: number };
  // undefined (key omitted) -> auto-detect a track in assets/
  // null (key explicitly set) -> no music, don't auto-detect either
  // string -> use that exact file
  musicPath?: string | null;
  // Not read by this script — render reads it straight from the step list,
  // see scripts/music-volume.ts. "quieter", "standard", "louder" or a number.
  musicVolume?: string | number;
  userAgent?: string;
  // Screen-Studio-style frame around the real footage — see
  // remotion/src/Composition.tsx and README.md's meta table for the
  // resolution rules (omitted / CSS string / file path).
  background?: string;
  padding?: number;
  cornerRadius?: number;
  shadow?: boolean;
  // Burned-in captions under the footage, timed off the same per-step
  // narration windows as the audio. Off by default — see README.md's
  // meta table.
  captions?: boolean;
  // Intro/outro title cards, shown before/after the captured demo. Each is
  // opt-in independently — a card only renders if its *Title is set, so
  // step lists that predate this feature (or just don't set these) are
  // unaffected. Deliberately does NOT fall back to `title` above — `title`
  // already has an established meaning (a descriptive label, shown only in
  // npm run preview's header) on every existing step list, so reusing it
  // here would silently add a 3s intro card to demos that never asked for
  // one just because they happen to set `title`.
  introTitle?: string;
  introSubtitle?: string;
  introDurationSec?: number;
  outroTitle?: string;
  outroSubtitle?: string;
  outroDurationSec?: number;
  // Explicit path only — unlike musicPath, this does NOT auto-detect an
  // image sitting in assets/, since picking the wrong image as a logo is a
  // much more visible mistake than picking the wrong background track.
  // undefined/null -> no logo. string -> use that exact file.
  logoPath?: string | null;
  [key: string]: unknown;
};

/**
 * Makes one clip, reading the line again if it wasn't read as written. If no
 * take is right, keeps the closest and notes what was heard in it: the mistake
 * may be in the listening, as with an unusual name.
 */
async function synthesize(text: string, outPath: string, voice: string) {
  // A clip's presence means "done, don't pay for it again", so it only gets
  // its real name once it's complete, playable and checked.
  const takePath = `${outPath}.take.mp3`;
  const closestPath = `${outPath}.closest.mp3`;
  let closest = { wrong: Infinity, heard: "" };

  for (let take = 1; take <= MAX_TAKES && closest.wrong > 0; take++) {
    execFileSync(
      "ffmpeg",
      [
        "-v", "error", "-y", "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
        "-b:a", "128k", takePath,
      ],
      { input: await speak(text, voice) }
    );
    getDurationSeconds(takePath);
    const heard = await transcribe(fs.readFileSync(takePath));
    const wrong = wordsWrong(text, heard);
    if (wrong > 0) console.log(`  Take ${take} of ${MAX_TAKES} sounded different: "${heard}"`);
    if (wrong < closest.wrong) {
      closest = { wrong, heard };
      fs.renameSync(takePath, closestPath);
    }
  }

  fs.rmSync(takePath, { force: true });
  // Before the clip gets its real name, so it's never reused without its note.
  if (closest.wrong > 0) fs.writeFileSync(heardPath(outPath), closest.heard);
  else fs.rmSync(heardPath(outPath), { force: true });
  fs.renameSync(closestPath, outPath);
}

/** The note kept beside a clip that didn't match the script. */
const heardPath = (clipPath: string) => clipPath.replace(/\.mp3$/, ".heard.txt");

// Named after everything that determines how a clip sounds. Editing a line or
// changing voice therefore gives a new file and never replaces one that an
// existing timing.json refers to, while renaming or reordering steps still
// finds the clips already made.
function clipName(text: string, voice: string): string {
  const key = JSON.stringify([SPEECH_VERSION, voice, text]);
  return `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.mp3`;
}

// A missing clip that timing.json refers to was deleted to get a fresh take,
// which won't be the same length. If a later line then fails, the old timing
// would place the new take wrongly, so drop it: render refuses without one.
function discardTimingThatUses(clipPath: string, timingPath: string) {
  if (!fs.existsSync(timingPath)) return;
  if (fs.readFileSync(timingPath, "utf-8").includes(path.basename(clipPath))) {
    fs.rmSync(timingPath);
  }
}

function getDurationSeconds(filePath: string): number {
  const out = execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath,
  ]);
  const duration = parseFloat(out.toString());
  if (!(duration > 0)) throw new Error(`Narration clip has no audio: ${filePath}`);
  return duration;
}

async function main() {
  const data = JSON.parse(fs.readFileSync(STEP_FILE, "utf-8"));
  const steps: Step[] = data.steps;
  const meta: Meta = data.meta ?? {};
  const voice = meta.voice ?? DEFAULT_VOICE;
  const problem = voiceProblem(voice);
  if (problem) throw new Error(problem);

  console.log(`Voice: ${voice}${meta.voice ? "" : " (default — set meta.voice in the step list to override)"}`);

  const out = demoPaths(STEP_FILE);
  fs.mkdirSync(out.audio, { recursive: true });

  const timing: Array<{
    id: string;
    narration?: string;
    audioFile?: string;
    startSec: number;
    durationSec: number;
  }> = [];

  let cursor = 0;
  let generated = 0;
  let reused = 0;
  const doubtful = new Map<string, string>(); // by clip, as steps can share one

  for (const step of steps) {
    const gapSec = (step.postDelayMs ?? DEFAULT_GAP_MS) / 1000;

    if (!step.narration) {
      timing.push({ id: step.id, startSec: cursor, durationSec: 0 });
      cursor += gapSec;
      continue;
    }

    const clipPath = path.join(out.audio, clipName(step.narration, voice));
    if (fs.existsSync(clipPath)) {
      reused++;
      console.log(`Reusing ${step.id}: ${clipPath}`);
    } else {
      console.log(`Synthesizing ${step.id}: "${step.narration}"`);
      discardTimingThatUses(clipPath, out.timing);
      await synthesize(step.narration, clipPath, voice);
      generated++;
    }
    if (fs.existsSync(heardPath(clipPath)) && !doubtful.has(clipPath)) {
      const heard = fs.readFileSync(heardPath(clipPath), "utf-8");
      doubtful.set(clipPath, `  ${step.id}: ${clipPath}\n    script: "${step.narration}"\n    heard:  "${heard}"`);
    }

    const duration = getDurationSeconds(clipPath);

    timing.push({
      id: step.id,
      narration: step.narration,
      audioFile: clipPath,
      startSec: cursor,
      durationSec: duration,
    });

    cursor += duration + gapSec;
  }

  // A card only renders if its own title is explicitly set — see the Meta
  // type's comment on why this doesn't fall back to meta.title.
  const introTitle = meta.introTitle;
  const outroTitle = meta.outroTitle;
  const introDurationSec = introTitle
    ? meta.introDurationSec ?? DEFAULT_CARD_DURATION_SEC
    : 0;
  const outroDurationSec = outroTitle
    ? meta.outroDurationSec ?? DEFAULT_CARD_DURATION_SEC
    : 0;

  // viewport and musicPath are resolved here (not read directly by capture.ts
  // or prepare-assets.sh from the step list) so there's one place downstream
  // scripts look for "what this demo actually asked for" — same reasoning as
  // the per-step timing budget above.
  fs.writeFileSync(
    out.timing,
    JSON.stringify(
      {
        totalDurationSec: cursor,
        voice,
        viewport: meta.viewport,
        musicPath: meta.musicPath,
        userAgent: meta.userAgent,
        background: meta.background,
        padding: meta.padding,
        cornerRadius: meta.cornerRadius,
        shadow: meta.shadow,
        captions: meta.captions ?? false,
        introTitle,
        introSubtitle: meta.introSubtitle,
        introDurationSec,
        outroTitle,
        outroSubtitle: meta.outroSubtitle,
        outroDurationSec,
        logoPath: meta.logoPath,
        steps: timing,
      },
      null,
      2
    )
  );

  console.log(`\nDone. Total narration length: ${cursor.toFixed(1)}s`);
  console.log(`Narration clips: ${generated} generated, ${reused} reused`);
  console.log(`Wrote ${out.timing}`);
  if (doubtful.size > 0) {
    console.warn(
      `\nListen to these before recording. No take matched the script, so the closest was kept:\n` +
        `${[...doubtful.values()].join("\n")}\n` +
        `If a clip sounds right, delete the .heard.txt file beside it to stop this reminder.\n` +
        `If not, delete the clip and run this again, or reword the line.`
    );
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
