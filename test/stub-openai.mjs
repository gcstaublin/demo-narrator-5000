// Preloaded into `npm run tts` by the tests (via NODE_OPTIONS). Replaces
// WebSocket and fetch, so narration never reaches OpenAI: each line read aloud
// comes back as a short burst of noise, different for every line of text so
// the tests can find each clip again in the finished video's soundtrack. The
// transcription that follows says the line was read as written.
//
// FAKE_TTS_FAIL_ON=<n> makes the nth reading fail like a quota error.
// FAKE_TTS_EMPTY=1 returns success with no audio in it.
// FAKE_TTS_LOG=<file> records the text of each reading that succeeded.
// FAKE_TTS_HEARD=<JSON list> is what the first transcriptions say instead; each
// reading is then half a second longer than the last, to tell takes apart.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const CLIP_SEC = 1.2;
const heard = JSON.parse(process.env.FAKE_TTS_HEARD ?? "null");
let calls = 0;
let lastLine = "";

function noise(line, voice) {
  const seed = createHash("sha256").update(`${voice}:${line}`).digest().readUInt32BE(0) >>> 1;
  const seconds = CLIP_SEC + (heard ? (calls - 1) * 0.5 : 0);
  return execFileSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", `anoisesrc=d=${seconds}:c=pink:a=0.6:r=24000:seed=${seed}`,
    "-f", "s16le", "-ac", "1", "-",
  ]);
}

globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super();
    if (!String(url).startsWith("wss://api.openai.com/v1/realtime?")) {
      throw new Error(`Unexpected network request in tests: ${url}`);
    }
    setTimeout(() => this.dispatchEvent(new Event("open")));
  }

  reply(event) {
    setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })));
  }

  send(data) {
    const message = JSON.parse(data);
    if (message.type === "session.update") {
      this.voice = message.session.audio.output.voice;
      this.reply({ type: "session.updated" });
    } else if (message.type === "conversation.item.create") {
      // The first line is the request to read what follows.
      lastLine = message.item.content[0].text.replace(/^.*\n/, "");
    } else if (message.type === "response.create") {
      calls++;
      if (calls === Number(process.env.FAKE_TTS_FAIL_ON)) {
        const error = { message: "stand-in quota error" };
        this.reply({ type: "response.done", response: { status: "failed", status_details: { error } } });
        return;
      }
      if (!process.env.FAKE_TTS_EMPTY) {
        const audio = noise(lastLine, this.voice);
        // In two parts, as real audio arrives in many.
        for (const part of [audio.subarray(0, 9999), audio.subarray(9999)]) {
          this.reply({ type: "response.output_audio.delta", delta: part.toString("base64") });
        }
        if (process.env.FAKE_TTS_LOG) fs.appendFileSync(process.env.FAKE_TTS_LOG, `${lastLine}\n`);
      }
      this.reply({ type: "response.done", response: { status: "completed" } });
    }
  }

  close() {
    setTimeout(() => this.dispatchEvent(new Event("close")));
  }
};

globalThis.fetch = async (url) => {
  if (String(url) !== "https://api.openai.com/v1/audio/transcriptions") {
    throw new Error(`Unexpected network request in tests: ${url}`);
  }
  return Response.json({ text: heard?.shift() ?? lastLine });
};
