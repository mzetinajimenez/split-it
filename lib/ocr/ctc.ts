// lib/ocr/ctc.ts: greedy CTC decoding for the text recogniser (#66).
//
// The recogniser outputs, for each of T horizontal time steps, a probability over C classes:
// class 0 is the CTC "blank", classes 1…D are the dictionary's characters, and class D + 1
// is a space (PaddleOCR's `use_space_char`). Greedy decoding takes the best class per step,
// collapses repeats, and drops blanks. The line's score is the mean of the kept steps' best
// probabilities.

/** The dictionary file → characters (one per line; CRLF tolerated, trailing newline ignored). */
export function parseDict(text: string): string[] {
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface Decoded {
  text: string;
  /** Mean best-class probability over the emitted characters; 0 when nothing was read. */
  score: number;
}

/**
 * Decode one line. `probs` is row-major `steps × classes` (already softmaxed, as PaddleOCR's
 * exported recognisers are); `dict` is the character list without blank or space.
 */
export function ctcDecode(probs: Float32Array, steps: number, classes: number, dict: readonly string[]): Decoded {
  let text = "";
  let sum = 0;
  let kept = 0;
  let prev = -1;
  for (let t = 0; t < steps; t++) {
    const base = t * classes;
    let best = 0;
    let bestP = probs[base];
    for (let c = 1; c < classes; c++) {
      const p = probs[base + c];
      if (p > bestP) {
        bestP = p;
        best = c;
      }
    }
    if (best !== 0 && best !== prev) {
      const ch = best <= dict.length ? dict[best - 1] : " ";
      text += ch;
      sum += bestP;
      kept++;
    }
    prev = best;
  }
  return { text, score: kept === 0 ? 0 : sum / kept };
}
