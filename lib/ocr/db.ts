// lib/ocr/db.ts: post-processing for the DB (Differentiable Binarization) text detector (#66).
//
// The detector outputs a probability map the size of its input: each pixel is the chance it
// sits inside a text line's shrunken "kernel". This turns that map into rotated boxes:
//
//   threshold → connected regions → minimum-area rotated rectangle → score → unclip
//
// Unclip grows each rectangle by d = area × ratio / perimeter on every side, undoing the
// shrink the model was trained with (PaddleOCR's default ratio is 1.5). For a rectangle the
// grown polygon is again a rectangle, so no general polygon offsetting is needed.
//
// Pure and local (no OpenCV): plain loops over typed arrays.

import type { Point, Quad } from "@/lib/ocr/types";

export interface DbOptions {
  /** Pixel probability above which a pixel is "text". */
  thresh: number;
  /** Mean probability a region needs to be kept. */
  boxThresh: number;
  unclipRatio: number;
  /** Regions whose shorter side is below this (map pixels) are dropped as specks. */
  minSize: number;
  maxCandidates: number;
}

export const DB_DEFAULTS: DbOptions = {
  thresh: 0.3,
  boxThresh: 0.6,
  unclipRatio: 1.5,
  minSize: 3,
  maxCandidates: 1000,
};

export interface DetectedBox {
  box: Quad;
  /** Mean probability over the region's pixels. */
  score: number;
}

/** A rotated rectangle: centre, unit axis `u` (the more horizontal side, u.x > 0), sizes. */
export interface RotatedRect {
  cx: number;
  cy: number;
  ux: number;
  uy: number;
  /** Extent along u. */
  width: number;
  /** Extent along the perpendicular (u rotated +90°, pointing down for an upright box). */
  height: number;
}

/** Andrew's monotone chain; returns the hull counter-clockwise (in y-down coords), no repeats. */
export function convexHull(points: readonly Point[]): Point[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length <= 2) return pts;
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * The minimum-area enclosing rectangle of a point set (rotating calipers over hull edges).
 * Degenerate sets (one point, a line) give a zero-width or zero-height rectangle.
 */
export function minAreaRect(points: readonly Point[]): RotatedRect {
  const hull = convexHull(points);
  if (hull.length === 0) return { cx: 0, cy: 0, ux: 1, uy: 0, width: 0, height: 0 };
  let best: { area: number; ux: number; uy: number; minU: number; maxU: number; minV: number; maxV: number } | null = null;
  const edges = hull.length === 1 ? 1 : hull.length;
  for (let i = 0; i < edges; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    let ex = b.x - a.x;
    let ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    if (len === 0) {
      ex = 1;
      ey = 0;
    } else {
      ex /= len;
      ey /= len;
    }
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of hull) {
      const pu = p.x * ex + p.y * ey;
      const pv = -p.x * ey + p.y * ex;
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (best === null || area < best.area - 1e-9) best = { area, ux: ex, uy: ey, minU, maxU, minV, maxV };
  }
  const { ux, uy, minU, maxU, minV, maxV } = best!;
  const mu = (minU + maxU) / 2;
  const mv = (minV + maxV) / 2;
  // Back from (u, v) to (x, y): p = u·e + v·e⊥ with e⊥ = (−ey, ex).
  const rect: RotatedRect = {
    cx: mu * ux - mv * uy,
    cy: mu * uy + mv * ux,
    ux,
    uy,
    width: maxU - minU,
    height: maxV - minV,
  };
  return normaliseAxis(rect);
}

/** Pick the more horizontal of the two axes as `u`, pointing right. */
function normaliseAxis(r: RotatedRect): RotatedRect {
  let { ux, uy, width, height } = r;
  if (Math.abs(uy) > Math.abs(ux)) {
    // Swap axes: the perpendicular (−uy, ux) becomes u.
    [ux, uy] = [-uy, ux];
    [width, height] = [height, width];
  }
  if (ux < 0 || (ux === 0 && uy < 0)) {
    ux = -ux;
    uy = -uy;
  }
  return { ...r, ux, uy, width, height };
}

/** The rectangle's corners as tl, tr, br, bl. */
export function rectCorners(r: RotatedRect): Quad {
  const hx = (r.ux * r.width) / 2;
  const hy = (r.uy * r.width) / 2;
  // Perpendicular, pointing "down" for an upright box: (−uy, ux).
  const vx = (-r.uy * r.height) / 2;
  const vy = (r.ux * r.height) / 2;
  return [
    { x: r.cx - hx - vx, y: r.cy - hy - vy },
    { x: r.cx + hx - vx, y: r.cy + hy - vy },
    { x: r.cx + hx + vx, y: r.cy + hy + vy },
    { x: r.cx - hx + vx, y: r.cy - hy + vy },
  ];
}

/** Grow a rectangle by d = area × ratio / perimeter on every side. */
export function unclip(r: RotatedRect, ratio: number): RotatedRect {
  const perimeter = 2 * (r.width + r.height);
  if (perimeter === 0) return r;
  const d = (r.width * r.height * ratio) / perimeter;
  return { ...r, width: r.width + 2 * d, height: r.height + 2 * d };
}

/**
 * Probability map (row-major, `width × height`) → text boxes in map coordinates, in the
 * order their regions were first met scanning top to bottom.
 */
export function dbBoxes(
  prob: Float32Array,
  width: number,
  height: number,
  options: Partial<DbOptions> = {},
): DetectedBox[] {
  const opt = { ...DB_DEFAULTS, ...options };
  const n = width * height;
  // 0 = background, 1 = unvisited text, 2 = visited.
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (prob[i] > opt.thresh) mask[i] = 1;

  const out: DetectedBox[] = [];
  const stack: number[] = [];
  let candidates = 0;
  for (let start = 0; start < n && candidates < opt.maxCandidates; start++) {
    if (mask[start] !== 1) continue;
    candidates++;
    // Flood fill (8-connected). Per row keep only the extreme x: the hull needs no more.
    const rowMin = new Map<number, number>();
    const rowMax = new Map<number, number>();
    let sum = 0;
    let count = 0;
    mask[start] = 2;
    stack.push(start);
    while (stack.length > 0) {
      const i = stack.pop()!;
      const x = i % width;
      const y = (i - x) / width;
      sum += prob[i];
      count++;
      const lo = rowMin.get(y);
      if (lo === undefined || x < lo) rowMin.set(y, x);
      const hi = rowMax.get(y);
      if (hi === undefined || x > hi) rowMax.set(y, x);
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
          const j = ny * width + nx;
          if (mask[j] === 1) {
            mask[j] = 2;
            stack.push(j);
          }
        }
      }
    }
    const points: Point[] = [];
    for (const [y, x] of rowMin) points.push({ x, y }, { x: rowMax.get(y)!, y });
    const rect = minAreaRect(points);
    if (Math.min(rect.width, rect.height) < opt.minSize) continue;
    const score = sum / count;
    if (score < opt.boxThresh) continue;
    const grown = unclip(rect, opt.unclipRatio);
    if (Math.min(grown.width, grown.height) < opt.minSize + 2) continue;
    out.push({ box: rectCorners(grown), score });
  }
  return out;
}
