/**
 * Opens the browser a demo runs in: the environment's settings, browser and
 * saved login. Shared by capture.ts and check.ts so both see the same site.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

export type Viewport = { width: number; height: number };

export type Config = {
  baseUrl: string;
  storageStatePath?: string | null;
  viewport: Viewport;
  userAgent?: string;
  browserChannel?: string;
  // Set by the user's say-so only: check.ts refuses to run without it.
  testSite?: boolean;
};

export function loadConfig(envName: string): Config {
  const file = path.join("config", `${envName}.json`);
  if (!fs.existsSync(file)) {
    console.error(`${file} not found: there are no settings for "${envName}".`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

export function loginCommand(envName: string): string {
  return `npx tsx auth/capture-login.ts --env ${envName}`;
}

export function requireSavedLogin(config: Config, envName: string) {
  if (config.storageStatePath && !fs.existsSync(config.storageStatePath)) {
    console.error(
      `No storageState found at ${config.storageStatePath}. Run:\n` +
        `  ${loginCommand(envName)}\n` +
        `first to authenticate.`
    );
    process.exit(1);
  }
}

export async function openSession(
  config: Config,
  options: { viewport: Viewport; userAgent?: string; recordVideoDir?: string }
) {
  const { viewport } = options;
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
  // meta.userAgent wins over the env's default, same precedence as viewport —
  // a per-demo decision beats a per-environment one.
  const userAgent = options.userAgent ?? config.userAgent ?? defaultUserAgent;
  console.log(
    `User-Agent: ${userAgent}${
      options.userAgent ?? config.userAgent
        ? ""
        : " (default desktop Chrome UA — set meta.userAgent or config.userAgent to override)"
    }`
  );

  const context = await browser.newContext({
    storageState: config.storageStatePath ?? undefined,
    viewport,
    recordVideo: options.recordVideoDir ? { dir: options.recordVideoDir, size: viewport } : undefined,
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

  return { browser, context };
}
