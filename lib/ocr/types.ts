// lib/ocr/types.ts: shared shapes for the on-device receipt scanner (#66, spec §9.3).
//
// Pure data only. Coordinates are image pixels, x to the right and y down.

export interface Point {
  x: number;
  y: number;
}

/** A text box's corners in reading order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = readonly [Point, Point, Point, Point];

/** An 8-bit single-channel image, row-major. */
export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** One recognised text box: where it is, what it says, and how sure the model was (0–1). */
export interface TextBox {
  box: Quad;
  text: string;
  score: number;
}

/** One rebuilt receipt line. `score` is the lowest recognition score among its boxes. */
export interface OcrLine {
  text: string;
  score: number;
}
