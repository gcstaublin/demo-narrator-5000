/**
 * How fast `fill` steps type. Shared so that preview-script.ts's estimate
 * matches what capture.ts does.
 */
const TYPING_MS_PER_CHAR = 80;
// Longer values are typed faster to fit in this, or in the step's narration
// if that's longer, since nobody wants to watch a whole paragraph being typed.
const MAX_TYPING_MS = 3000;

/** Splits text into what a viewer sees as single characters (e.g. an emoji). */
export function splitCharacters(value: string): string[] {
  return Array.from(new Intl.Segmenter().segment(value), (s) => s.segment);
}

/** How long typing `value` should take. The first character is immediate. */
export function typingDurationMs(value: string, narrationMs: number): number {
  const delays = Math.max(0, splitCharacters(value).length - 1);
  return Math.min(delays * TYPING_MS_PER_CHAR, Math.max(MAX_TYPING_MS, narrationMs));
}
