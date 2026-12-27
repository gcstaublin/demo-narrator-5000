/**
 * Compares what was said with what the script says, ignoring differences that
 * are only in how speech gets written down: capitals, punctuation, accents,
 * "two" or "2", "tool shop" or "toolshop".
 */
const SMALL = (
  "zero one two three four five six seven eight nine ten eleven twelve thirteen " +
  "fourteen fifteen sixteen seventeen eighteen nineteen"
).split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

function words(text: string): string[] {
  const found = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\p{M}'’]/gu, "")
    .replace(/%/g, " percent ")
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

  const result: string[] = [];
  for (let i = 0; i < found.length; i++) {
    const tens = TENS.indexOf(found[i]);
    const units = SMALL.indexOf(found[tens < 0 ? i : i + 1]);
    if (tens < 0) {
      result.push(units < 0 ? found[i] : String(units));
    } else if (units >= 1 && units <= 9) {
      result.push(String((tens + 2) * 10 + units));
      i++;
    } else {
      result.push(String((tens + 2) * 10));
    }
  }
  return result;
}

/** How many words were added, dropped or changed; 0 if it was read as written. */
export function wordsWrong(script: string, heard: string): number {
  const a = words(script);
  const b = words(heard);
  if (a.join("") === b.join("")) return 0;

  // Edit distance, one row at a time.
  let row = b.map((_, j) => j + 1);
  a.forEach((word, i) => {
    let diagonal = i;
    let left = i + 1;
    row = row.map((above, j) => {
      left = Math.min(above + 1, left + 1, diagonal + (word === b[j] ? 0 : 1));
      diagonal = above;
      return left;
    });
  });
  return row.at(-1) ?? a.length;
}
