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
  let space = "";
  for (const sentence of splitSentences(text.replace(/\s+/g, " ").trim())) {
    const [first, ...rest] = wrapEvenly(sentence.trim(), maxWidth, measure);
    // Short sentences share a line, spaced as they are in the narration.
    const joined = lines.length ? lines[lines.length - 1] + space + first : "";
    if (joined && fits(joined)) lines[lines.length - 1] = joined;
    else lines.push(first);
    lines.push(...rest);
    space = sentence.endsWith(" ") ? " " : "";
  }
  return lines;
}

/** Splits text into sentences, each keeping the space after it, if any. */
function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let ended = true;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text)) {
    if (ended) sentences.push(segment);
    else sentences[sentences.length - 1] += segment;
    // The segmenter also breaks inside e.g. "example.com/search?q=shoes".
    // Only Chinese and Japanese sentences really end without a space.
    ended = segment.endsWith(" ") || /[。｡！？．][\p{Pe}\p{Pf}]*$/u.test(segment);
  }
  return sentences;
}

/** Uses the narrowest width that doesn't need more lines than `maxWidth`. */
function wrapEvenly(text: string, maxWidth: number, measure: Measure): string[] {
  let best = wrap(text, maxWidth, measure);
  if (best.length < 2) return best;
  // Going narrower than a word would break it, e.g. a web address, so stop
  // there unless it's too wide for any line.
  const words = text.split(" ").map(measure);
  let tooNarrow = Math.max(0, ...words.filter((width) => width <= maxWidth));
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
