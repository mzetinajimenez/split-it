import { describe, expect, it } from "vitest";
import { ctcDecode, parseDict } from "@/lib/ocr/ctc";

const DICT = ["a", "b", "c", "1", "."];
// Classes: 0 blank, 1..5 dict, 6 space.
const C = DICT.length + 2;

/** One-hot-ish steps: each entry is [class, probability]; the rest share what's left. */
function probs(steps: [number, number][]): Float32Array {
  const out = new Float32Array(steps.length * C);
  steps.forEach(([cls, p], t) => {
    for (let c = 0; c < C; c++) out[t * C + c] = c === cls ? p : (1 - p) / (C - 1);
  });
  return out;
}

describe("ctcDecode", () => {
  it("collapses repeats and drops blanks", () => {
    // a a _ b b b _ _ c
    const p = probs([
      [1, 0.9],
      [1, 0.9],
      [0, 0.9],
      [2, 0.8],
      [2, 0.8],
      [2, 0.8],
      [0, 0.9],
      [0, 0.9],
      [3, 0.7],
    ]);
    expect(ctcDecode(p, 9, C, DICT).text).toBe("abc");
  });

  it("keeps a doubled character separated by a blank", () => {
    const p = probs([
      [4, 0.9],
      [0, 0.9],
      [4, 0.9],
    ]);
    expect(ctcDecode(p, 3, C, DICT).text).toBe("11");
  });

  it("maps the last class to a space", () => {
    const p = probs([
      [1, 0.9],
      [6, 0.9],
      [2, 0.9],
    ]);
    expect(ctcDecode(p, 3, C, DICT).text).toBe("a b");
  });

  it("scores the mean best probability over the emitted characters only", () => {
    const p = probs([
      [1, 0.9],
      [1, 0.5],
      [0, 0.99],
      [2, 0.7],
    ]);
    // Emitted at steps 0 (0.9) and 3 (0.7); the repeat and the blank don't count.
    expect(ctcDecode(p, 4, C, DICT).score).toBeCloseTo(0.8);
  });

  it("returns empty text with score 0 for all blanks", () => {
    expect(ctcDecode(probs([[0, 0.99]]), 1, C, DICT)).toEqual({ text: "", score: 0 });
    expect(ctcDecode(new Float32Array(0), 0, C, DICT)).toEqual({ text: "", score: 0 });
  });
});

describe("parseDict", () => {
  it("reads one character per line with LF or CRLF and a trailing newline", () => {
    expect(parseDict("a\nb\nc\n")).toEqual(["a", "b", "c"]);
    expect(parseDict("a\r\nb\r\n$\r\n")).toEqual(["a", "b", "$"]);
  });

  it("keeps a space entry", () => {
    expect(parseDict("a\n \nb")).toEqual(["a", " ", "b"]);
  });
});
