/**
 * How the video looks around the footage: meta.padding, cornerRadius, shadow
 * and background, and the recording shape that leaves the same padding on
 * every side.
 */

// Must match Root.tsx's CANVAS_WIDTH/CANVAS_HEIGHT.
const CANVAS_WIDTH = 1920;
const CANVAS_HEIGHT = 1080;

type Size = { width: number; height: number };

/**
 * meta.padding's named settings. A percentage is how much of the video's width
 * the left and right padding take up together, which is how Screen Studio's
 * padding slider appears to work, so numbers can be carried over from it.
 */
const PADDINGS: Record<string, string | number> = { standard: "10%", spacious: "20%", "full-bleed": 32 };
const MAX_PADDING_PX = 400;

/** meta.cornerRadius's named settings, in pixels. */
const CORNERS: Record<string, number> = { square: 0, standard: 12, rounded: 32 };

/** meta.background's named settings. */
const BACKGROUNDS: Record<string, string> = {
  dark: "linear-gradient(160deg, #2B2E36 0%, #14151A 100%)",
  "blue-purple": "linear-gradient(in oklch 90deg, #4BA3F7 0%, #9D2398 100%)",
  sunset: "linear-gradient(in oklch 90deg, #FFA45B 0%, #D6336C 100%)",
  light: "#E9EAED",
};

// Average brightness (0 to 1) from which white text gets hard to read.
const LIGHT_FROM = 0.6;
// Desktop and laptop screens are at least this much wider than tall, and this
// tall. Phones (even sideways) and tablets aren't, and there the shape is part
// of what's being shown.
const DESKTOP_RATIO = 1.5;
const DESKTOP_MIN_HEIGHT = 600;

const names = (presets: Record<string, unknown>) => Object.keys(presets).map((p) => `"${p}"`).join(", ");

/** Turns meta.padding into pixels on each side. */
export function paddingPx(setting: unknown): number {
  let value = setting ?? "standard";
  if (typeof value === "string" && Object.hasOwn(PADDINGS, value)) value = PADDINGS[value];
  const percent = typeof value === "string" && value.match(/^(\d+(?:\.\d+)?)%$/);
  const px = percent ? Math.round((CANVAS_WIDTH * Number(percent[1])) / 100 / 2) : value;
  if (typeof px === "number" && px >= 0 && px <= MAX_PADDING_PX) return px;
  throw new Error(
    `meta.padding must be ${names(PADDINGS)}, a percentage like "15%" (up to ` +
      `"${Math.floor((MAX_PADDING_PX * 200) / CANVAS_WIDTH)}%"), or a number of pixels up to ${MAX_PADDING_PX}, not ${JSON.stringify(setting)}.`
  );
}

function cornerPx(setting: unknown): number {
  const value = setting ?? "standard";
  if (typeof value === "string" && Object.hasOwn(CORNERS, value)) return CORNERS[value];
  if (typeof value === "number" && value >= 0) return value;
  throw new Error(`meta.cornerRadius must be ${names(CORNERS)}, or a number of pixels, not ${JSON.stringify(value)}.`);
}

/** Whether a CSS background is light, going by its hex colours. */
function isLight(css: string): boolean {
  const colors = [...css.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})(?![0-9a-f])/gi)].map(([, hex]) => {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  });
  return colors.length > 0 && colors.reduce((sum, c) => sum + c, 0) / colors.length >= LIGHT_FROM;
}

/** What the composition needs. `background` is CSS, or an image's path. */
export function resolveLook(meta: any = {}) {
  const { shadow = true, background: chosen } = meta ?? {};
  if (typeof shadow !== "boolean") throw new Error(`meta.shadow must be true or false, not ${JSON.stringify(shadow)}.`);
  const name = chosen ?? "dark";
  if (typeof name !== "string" || !name.trim()) {
    throw new Error(`meta.background must be ${names(BACKGROUNDS)}, a CSS colour or gradient, or an image's path, not ${JSON.stringify(name)}.`);
  }
  const background = Object.hasOwn(BACKGROUNDS, name) ? BACKGROUNDS[name] : name;
  return {
    padding: paddingPx(meta?.padding),
    cornerRadius: cornerPx(meta?.cornerRadius),
    shadow,
    background,
    lightBackground: isLight(background),
  };
}

/**
 * The size to record at so that the padding comes out the same on every side.
 * Only the height changes, so the page keeps the layout it has at that width.
 * Phone and tablet sizes are left as they are. Pass the size that was asked
 * for: with a lot of padding, the result can be too short to look like a desktop.
 */
export function evenViewport(viewport: Size, padding: unknown): Size {
  const px = paddingPx(padding);
  const { width, height } = viewport;
  if (width / height < DESKTOP_RATIO || height < DESKTOP_MIN_HEIGHT) return viewport;
  // Even, because the video format needs it.
  const even = 2 * Math.round((width * (CANVAS_HEIGHT - px * 2)) / (CANVAS_WIDTH - px * 2) / 2);
  return { width, height: even };
}
