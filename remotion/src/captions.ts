/** Splitting narration into captions short enough to show on one line. */

type Measure = (text: string) => number;

/**
 * Splits narration into single lines no wider than `maxWidth`. Lines end with
 * a sentence where possible; a sentence that needs several is divided evenly,
 * so that it doesn't end with a stray word.
 */
export function splitCaption(text: string, maxWidth: number, measure: Measure): string[] {
  const fits = (line: string) => measure(line) <= maxWidth;
  const lines: string[] = [];
  const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
  for (const { segment } of sentences.segment(text.replace(/\s+/g, " ").trim())) {
    for (const line of wrapEvenly(segment.trim(), maxWidth, measure)) {
      const joined = lines.length ? `${lines[lines.length - 1]} ${line}` : line;
      if (lines.length && fits(joined)) lines[lines.length - 1] = joined;
      else lines.push(line);
    }
  }
  return lines;
}

/** Uses the narrowest width that doesn't need more lines than `maxWidth`. */
function wrapEvenly(text: string, maxWidth: number, measure: Measure): string[] {
  let best = wrap(text, maxWidth, measure);
  if (best.length < 2) return best;
  let tooNarrow = 0;
  let wideEnough = maxWidth;
  while (wideEnough - tooNarrow > 1) {
    const width = (tooNarrow + wideEnough) / 2;
    const lines = wrap(text, width, measure);
    if (lines.length === best.length && lines.every((l) => measure(l) <= width)) {
      best = lines;
      wideEnough = width;
    } else {
      tooNarrow = width;
    }
  }
  return best;
}

function wrap(text: string, width: number, measure: Measure): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const extended = line ? `${line} ${word}` : word;
    if (measure(extended) <= width) {
      line = extended;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    // Usually one pass. A word too wide for a line of its own (a long URL, or
    // a language written without spaces) is broken between characters.
    for (const { segment } of new Intl.Segmenter().segment(word)) {
      if (line && measure(line + segment) > width) {
        lines.push(line);
        line = "";
      }
      line += segment;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * When to show each line, in frames from the start of the narration. There
 * are no word timings to go by, so each line gets time in proportion to its
 * length. The last one stays for `holdFrames` after the narration ends.
 */
export function scheduleCaption(lines: string[], narrationFrames: number, holdFrames: number) {
  const total = lines.reduce((sum, line) => sum + line.length, 0);
  let spoken = 0;
  return lines.map((text, i) => {
    const from = Math.round((spoken / total) * narrationFrames);
    spoken += text.length;
    const end = Math.round((spoken / total) * narrationFrames);
    const isLast = i === lines.length - 1;
    return { text, from, durationInFrames: Math.max(1, end - from + (isLast ? holdFrames : 0)) };
  });
}
