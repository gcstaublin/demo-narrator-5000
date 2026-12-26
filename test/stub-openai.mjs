// Preloaded into `npm run tts` by the tests (via NODE_OPTIONS). Replaces
// fetch, so narration never reaches OpenAI: each request gets back a short
// burst of noise, different for every line of text so the tests can find
// each clip again in the finished video's soundtrack.
//
// FAKE_TTS_FAIL_ON=<n> makes the nth request fail like a quota error.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const CLIP_SEC = 1.2;
let calls = 0;

globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://api.openai.com/v1/audio/speech") {
    throw new Error(`Unexpected network request in tests: ${url}`);
  }
  calls++;
  if (calls === Number(process.env.FAKE_TTS_FAIL_ON)) {
    return new Response("stand-in quota error", { status: 429 });
  }
  const { input, voice } = JSON.parse(init.body);
  const seed = createHash("sha256").update(`${voice}:${input}`).digest().readUInt32BE(0) >>> 1;
  const mp3 = execFileSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", `anoisesrc=d=${CLIP_SEC}:c=pink:a=0.6:r=24000:seed=${seed}`,
    "-f", "mp3", "-b:a", "64k", "-",
  ]);
  return new Response(mp3);
};
