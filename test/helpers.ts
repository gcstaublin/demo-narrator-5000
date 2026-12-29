import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(TEST_DIR);

export type Rgb = [number, number, number];

/**
 * Serves a page from test/ after `delayMs`, standing in for a slow app.
 * Whatever the page POSTs back is kept in `reports`.
 */
export async function startServer(delayMs: number, page = "page.html") {
  const html = fs.readFileSync(path.join(TEST_DIR, page));
  const reports: any[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        reports.push(JSON.parse(body));
        res.end();
      });
      return;
    }
    setTimeout(() => res.setHeader("content-type", "text/html").end(html), delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    reports,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Serves small pages written in the test itself, by path. */
export async function startSite(pages: Record<string, string>) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html").end(pages[req.url ?? ""] ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * A throwaway copy of the pipeline, so tests never touch the repo's own
 * output/, config/ or steps/.
 */
export class Workspace {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-narrator-test-"));

  constructor() {
    for (const item of ["scripts", "remotion", "package.json", "tsconfig.json"]) {
      fs.cpSync(path.join(REPO, item), this.path(item), { recursive: true });
    }
    fs.symlinkSync(path.join(REPO, "node_modules"), this.path("node_modules"));
    this.write(".env", "OPENAI_API_KEY=not-a-real-key\n");
  }

  path(...parts: string[]) {
    return path.join(this.dir, ...parts);
  }

  write(file: string, content: unknown) {
    fs.mkdirSync(path.dirname(this.path(file)), { recursive: true });
    fs.writeFileSync(
      this.path(file),
      typeof content === "string" ? content : JSON.stringify(content, null, 2)
    );
  }

  timing(demo: string): any {
    return JSON.parse(fs.readFileSync(this.path("output", demo, "timing.json"), "utf-8"));
  }

  /** The narration clip a demo uses for a step. */
  clip(demo: string, stepId: string): string {
    return this.path(this.timing(demo).steps.find((s: any) => s.id === stepId).audioFile);
  }

  /** Runs an npm script here. Resolves (never rejects) with code and output. */
  run(script: string, args: string[] = [], env: Record<string, string> = {}) {
    if (script === "tts") {
      env = { ...env, NODE_OPTIONS: `--import ${pathToFileURL(path.join(TEST_DIR, "stub-openai.mjs"))}` };
    }
    return this.spawn("npm", ["run", script, "--", ...args], env);
  }

  /** Runs Remotion directly, for footage that prepare-assets.sh would re-encode. */
  runRemotion(args: string[]) {
    return this.spawn(this.path("node_modules/.bin/remotion"), args);
  }

  private spawn(command: string, args: string[], env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        // Wins over any real key already exported in the developer's shell.
        OPENAI_API_KEY: "not-a-real-key",
        ...env,
      };
      // Set by node's test runner; meaningless to the pipeline's processes.
      delete childEnv.NODE_TEST_CONTEXT;
      const child = spawn(command, args, { cwd: this.dir, env: childEnv });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    });
  }

  remove() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Writes a small solid-colour image. */
export function writeImage(file: string, color: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=64x36`, "-frames:v", "1", file]);
}

/** Writes noise like the stand-in narration's: parts of [amplitude (0 to 1), seconds]. */
export function writeNoise(file: string, ...parts: [number, number][]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const noise = parts.flatMap(([amplitude, seconds]) => [
    "-f", "lavfi", "-i", `anoisesrc=d=${seconds}:c=pink:a=${amplitude}:r=24000:seed=7`,
  ]);
  execFileSync("ffmpeg", ["-v", "error", ...noise, "-filter_complex", `concat=n=${parts.length}:v=0:a=1`, file]);
}

/** Writes footage whose frames each show their own number, in binary: 10 bars, lowest bit first, white for 1. */
export function writeNumberedFootage(file: string, size: { width: number; height: number }, fps: number, seconds: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", `color=black:s=${size.width}x${size.height}:r=${fps}:d=${seconds}`,
    "-vf", `geq=lum='if(mod(floor(N/pow(2,floor(X/${size.width / 10}))),2),235,16)':cb=128:cr=128`,
    "-c:v", "libx264", "-g", "1", "-pix_fmt", "yuv420p", file,
  ]);
}

/** Writes footage of plain pages, each a colour with a border of another (60 px unless given), shown for some seconds. */
export function writePages(file: string, size: { width: number; height: number }, fps: number, pages: [color: string, border: string, seconds: number, thickness?: number][]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inputs = pages.flatMap(([color, , seconds]) => [
    "-f", "lavfi", "-i", `color=${color}:s=${size.width}x${size.height}:r=${fps}:d=${seconds}`,
  ]);
  const borders = pages.map(([, border, , thickness = 60], i) => `[${i}:v]drawbox=color=${border}:t=${thickness}[p${i}];`).join("");
  const joined = `${pages.map((_, i) => `[p${i}]`).join("")}concat=n=${pages.length}:v=1`;
  execFileSync("ffmpeg", ["-v", "error", ...inputs, "-filter_complex", borders + joined, "-b:v", "4M", file]);
}

/** Writes a copy of some footage without its first `sec` seconds, as prepare-assets.sh does. */
export function trimStart(from: string, sec: number, to: string) {
  execFileSync("ffmpeg", ["-v", "error", "-i", from, "-ss", String(sec), to]);
}

function ffmpeg(args: string[]): Buffer {
  return execFileSync("ffmpeg", ["-v", "error", ...args, "-"], { maxBuffer: 1e9 });
}

/** Average colour of a small square centred on (x, y), for every frame. */
export function colorOverTime(file: string, x: number, y: number, size: number, fps: number): Rgb[] {
  const crop = `crop=${size}:${size}:${Math.round(x - size / 2)}:${Math.round(y - size / 2)}`;
  const raw = ffmpeg([
    "-i", file,
    "-vf", `fps=${fps},format=rgb24,${crop},scale=1:1:flags=area`,
    "-f", "rawvideo", "-pix_fmt", "rgb24",
  ]);
  const colors: Rgb[] = [];
  for (let i = 0; i + 2 < raw.length; i += 3) colors.push([raw[i], raw[i + 1], raw[i + 2]]);
  return colors;
}

export const AUDIO_RATE = 4000;

export function readAudio(file: string): Float32Array {
  const raw = ffmpeg(["-i", file, "-ac", "1", "-ar", String(AUDIO_RATE), "-f", "f32le"]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

/**
 * Finds a clip anywhere in a soundtrack by cross-correlation. `match` runs
 * from 0 (not there) to 1 (identical).
 */
export function findClip(clip: Float32Array, track: Float32Array) {
  const probe = clip.subarray(0, AUDIO_RATE / 2);
  let probeEnergy = 0;
  for (const v of probe) probeEnergy += v * v;
  let best = { atSec: -1, match: 0 };
  for (let i = 0; i + probe.length <= track.length; i++) {
    let dot = 0;
    let energy = 0;
    for (let j = 0; j < probe.length; j++) {
      dot += track[i + j] * probe[j];
      energy += track[i + j] ** 2;
    }
    const match = dot / Math.sqrt(energy * probeEnergy + 1e-9);
    if (match > best.match) best = { atSec: i / AUDIO_RATE, match };
  }
  return best;
}
