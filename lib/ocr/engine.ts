// lib/ocr/engine.ts: the scanner pipeline between pixels and lines (#66, spec §9.3).
//
//   gray image → detector input → DB boxes → crop each box upright → recogniser → CTC
//              → rows (lib/ocr/rows.ts)
//
// The two neural networks (PP-OCRv5 mobile detection and recognition) are reached through
// `OcrModels`, so this file has no onnxruntime import: the Web Worker supplies real sessions,
// and Vitest supplies fakes. Everything else is pure math over typed arrays.

import { ctcDecode } from "@/lib/ocr/ctc";
import { dbBoxes, type DbOptions } from "@/lib/ocr/db";
import { resizeGray, sample } from "@/lib/ocr/image";
import { buildRows } from "@/lib/ocr/rows";
import type { GrayImage, OcrLine, Point, Quad, TextBox } from "@/lib/ocr/types";

/** A float tensor in NCHW order (N = 1 here). */
export interface Tensor {
  data: Float32Array;
  dims: readonly number[];
}

export interface OcrModels {
  /** [1, 3, H, W] normalised image → [1, 1, H, W] text probability map. */
  detect(input: Tensor): Promise<Tensor>;
  /** [1, 3, 48, W] normalised line image → [1, T, C] class probabilities. */
  recognise(input: Tensor): Promise<Tensor>;
}

/** The detector sees at least this many pixels on the short side (RapidOCR's default)… */
export const DET_MIN_SIDE = 736;
/** …and at most this many on the long side. */
export const DET_MAX_SIDE = 2000;
export const REC_HEIGHT = 48;
/** PaddleOCR pads every recogniser input to at least this width (its 320 × 48 default). */
export const REC_MIN_WIDTH = 320;
/** Very long boxes are squeezed rather than fed at full width. */
export const REC_MAX_WIDTH = 3200;
/** Lines the recogniser is less sure of than this are dropped (PaddleOCR's drop_score). */
export const DROP_SCORE = 0.5;

const DET_MEAN = [0.485, 0.456, 0.406];
const DET_STD = [0.229, 0.224, 0.225];

const roundTo32 = (v: number) => Math.max(32, Math.round(v / 32) * 32);

/** Detector input size for an image: scale so the short side ≥ 736, long side ≤ 2000, ×32. */
export function detectorSize(width: number, height: number): { width: number; height: number } {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const up = short < DET_MIN_SIDE ? DET_MIN_SIDE / short : 1;
  const s = Math.min(up, DET_MAX_SIDE / long);
  return { width: roundTo32(width * s), height: roundTo32(height * s) };
}

/** Gray → [1, 3, H, W] with ImageNet normalisation (the gray value repeated per channel). */
export function detectorInput(img: GrayImage): Tensor {
  const { width, height, data } = img;
  const plane = width * height;
  const out = new Float32Array(3 * plane);
  for (let c = 0; c < 3; c++) {
    const m = DET_MEAN[c];
    const s = DET_STD[c];
    const off = c * plane;
    for (let i = 0; i < plane; i++) out[off + i] = (data[i] / 255 - m) / s;
  }
  return { data: out, dims: [1, 3, height, width] };
}

const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * Crop a (possibly rotated) box upright to a [1, 3, 48, W] recogniser input, normalised to
 * [−1, 1], right-padded with 0 up to REC_MIN_WIDTH. Returns null for a degenerate box.
 */
export function recogniserInput(img: GrayImage, box: Quad): Tensor | null {
  const [tl, tr, , bl] = box;
  const boxW = dist(tl, tr);
  const boxH = dist(tl, bl);
  if (boxW < 1 || boxH < 1) return null;
  const outW = Math.min(REC_MAX_WIDTH, Math.max(1, Math.ceil((REC_HEIGHT * boxW) / boxH)));
  const width = Math.max(REC_MIN_WIDTH, outW);
  const plane = REC_HEIGHT * width;
  const out = new Float32Array(3 * plane);
  const ux = (tr.x - tl.x) / outW;
  const uy = (tr.y - tl.y) / outW;
  const vx = (bl.x - tl.x) / REC_HEIGHT;
  const vy = (bl.y - tl.y) / REC_HEIGHT;
  for (let y = 0; y < REC_HEIGHT; y++) {
    for (let x = 0; x < outW; x++) {
      const px = tl.x + (x + 0.5) * ux + (y + 0.5) * vx;
      const py = tl.y + (x + 0.5) * uy + (y + 0.5) * vy;
      const v = sample(img, px, py) / 127.5 - 1;
      const i = y * width + x;
      out[i] = v;
      out[plane + i] = v;
      out[2 * plane + i] = v;
    }
  }
  return { data: out, dims: [1, 3, REC_HEIGHT, width] };
}

/** Clamp a box's corners into the image. */
function clampQuad(q: Quad, width: number, height: number): Quad {
  const c = (p: Point): Point => ({ x: Math.min(Math.max(p.x, 0), width), y: Math.min(Math.max(p.y, 0), height) });
  return [c(q[0]), c(q[1]), c(q[2]), c(q[3])];
}

export interface RecogniseOptions {
  dict: readonly string[];
  db?: Partial<DbOptions>;
  /** Called after each box is read, for a progress bar. */
  onBox?: (done: number, total: number) => void;
  /** Checked between model calls; return true to stop early (throws "cancelled"). */
  cancelled?: () => boolean;
}

/** Detect and read every text box in a (preprocessed) gray image. */
export async function readBoxes(img: GrayImage, models: OcrModels, opts: RecogniseOptions): Promise<TextBox[]> {
  const size = detectorSize(img.width, img.height);
  const det = await models.detect(detectorInput(resizeGray(img, size.width, size.height)));
  const mapH = det.dims[det.dims.length - 2];
  const mapW = det.dims[det.dims.length - 1];
  const sx = img.width / mapW;
  const sy = img.height / mapH;
  const found = dbBoxes(det.data, mapW, mapH, opts.db).map(({ box }) =>
    clampQuad(box.map((p) => ({ x: p.x * sx, y: p.y * sy })) as unknown as Quad, img.width, img.height),
  );

  const out: TextBox[] = [];
  for (let i = 0; i < found.length; i++) {
    if (opts.cancelled?.()) throw new Error("cancelled");
    const input = recogniserInput(img, found[i]);
    if (input) {
      const rec = await models.recognise(input);
      const [, steps, classes] = rec.dims;
      const { text, score } = ctcDecode(rec.data, steps, classes, opts.dict);
      if (text.trim() !== "" && score >= DROP_SCORE) out.push({ box: found[i], text, score });
    }
    opts.onBox?.(i + 1, found.length);
  }
  return out;
}

/** The whole pipeline: gray image → receipt lines, top to bottom. */
export async function recogniseLines(img: GrayImage, models: OcrModels, opts: RecogniseOptions): Promise<OcrLine[]> {
  return buildRows(await readBoxes(img, models, opts));
}
