import { describe, expect, it } from "vitest";
import { convexHull, dbBoxes, minAreaRect, rectCorners, unclip } from "@/lib/ocr/db";
import type { Point } from "@/lib/ocr/types";

/** A probability map with `p` inside each filled rectangle (rotated by `deg` about its centre). */
function map(
  width: number,
  height: number,
  rects: { cx: number; cy: number; w: number; h: number; deg?: number; p?: number }[],
): Float32Array {
  const out = new Float32Array(width * height);
  for (const r of rects) {
    const a = ((r.deg ?? 0) * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = x - r.cx;
        const dy = y - r.cy;
        const u = dx * c + dy * s;
        const v = -dx * s + dy * c;
        if (Math.abs(u) <= r.w / 2 && Math.abs(v) <= r.h / 2) out[y * width + x] = r.p ?? 0.9;
      }
    }
  }
  return out;
}

const close = (a: Point, b: Point, tol = 1.5) => Math.hypot(a.x - b.x, a.y - b.y) <= tol;

describe("convexHull / minAreaRect", () => {
  it("hulls a square with interior points", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 4, y: 4 },
      { x: 0, y: 4 },
      { x: 2, y: 2 },
      { x: 1, y: 3 },
    ];
    expect(convexHull(pts)).toHaveLength(4);
  });

  it("finds the tight rectangle around a rotated one", () => {
    const a = (30 * Math.PI) / 180;
    const pts: Point[] = [];
    for (const [u, v] of [
      [-50, -10],
      [50, -10],
      [50, 10],
      [-50, 10],
      [0, 0],
      [20, 5],
    ]) {
      pts.push({ x: 200 + u * Math.cos(a) - v * Math.sin(a), y: 100 + u * Math.sin(a) + v * Math.cos(a) });
    }
    const r = minAreaRect(pts);
    expect(r.width).toBeCloseTo(100, 5);
    expect(r.height).toBeCloseTo(20, 5);
    expect(r.cx).toBeCloseTo(200, 5);
    expect(r.cy).toBeCloseTo(100, 5);
    expect(Math.atan2(r.uy, r.ux)).toBeCloseTo(a, 5);
  });

  it("picks the more horizontal axis as the width, pointing right", () => {
    const r = minAreaRect([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 40 },
      { x: 0, y: 40 },
    ]);
    // A tall narrow box is still read as an upright box 10 wide and 40 tall.
    expect(r.ux).toBeCloseTo(1);
    expect(r.width).toBeCloseTo(10);
    expect(r.height).toBeCloseTo(40);
  });

  it("orders corners tl, tr, br, bl", () => {
    const [tl, tr, br, bl] = rectCorners({ cx: 50, cy: 20, ux: 1, uy: 0, width: 100, height: 40 });
    expect([tl, tr, br, bl]).toEqual([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 40 },
      { x: 0, y: 40 },
    ]);
  });

  it("unclips by area × ratio / perimeter on every side", () => {
    const r = unclip({ cx: 0, cy: 0, ux: 1, uy: 0, width: 100, height: 20 }, 1.5);
    const d = (100 * 20 * 1.5) / 240;
    expect(r.width).toBeCloseTo(100 + 2 * d);
    expect(r.height).toBeCloseTo(20 + 2 * d);
  });
});

describe("dbBoxes", () => {
  it("finds one box per text region, grown back by the unclip", () => {
    const prob = map(300, 120, [
      { cx: 80, cy: 30, w: 100, h: 12 },
      { cx: 220, cy: 30, w: 40, h: 12 },
      { cx: 120, cy: 80, w: 180, h: 12 },
    ]);
    const boxes = dbBoxes(prob, 300, 120);
    expect(boxes).toHaveLength(3);
    // Region 1: pixel centres span 100 × 12 (101 × 13 pixels → extents 100 × 12).
    const [tl, tr, br, bl] = boxes[0].box;
    const d = (100 * 12 * 1.5) / (2 * 112);
    expect(close(tl, { x: 30 - d, y: 24 - d })).toBe(true);
    expect(close(tr, { x: 130 + d, y: 24 - d })).toBe(true);
    expect(close(br, { x: 130 + d, y: 36 + d })).toBe(true);
    expect(close(bl, { x: 30 - d, y: 36 + d })).toBe(true);
    expect(boxes[0].score).toBeCloseTo(0.9);
  });

  it("follows a tilted line", () => {
    const boxes = dbBoxes(map(400, 200, [{ cx: 200, cy: 100, w: 300, h: 14, deg: 5 }]), 400, 200);
    expect(boxes).toHaveLength(1);
    const [tl, tr] = boxes[0].box;
    expect(Math.atan2(tr.y - tl.y, tr.x - tl.x)).toBeCloseTo((5 * Math.PI) / 180, 1);
  });

  it("drops specks below the minimum size and regions below the box threshold", () => {
    const prob = map(200, 100, [
      { cx: 20, cy: 20, w: 1, h: 1 },
      { cx: 100, cy: 50, w: 80, h: 10, p: 0.45 },
    ]);
    expect(dbBoxes(prob, 200, 100)).toEqual([]);
    expect(dbBoxes(prob, 200, 100, { boxThresh: 0.4 })).toHaveLength(1);
  });

  it("returns nothing for an empty map", () => {
    expect(dbBoxes(new Float32Array(64 * 64), 64, 64)).toEqual([]);
  });

  it("caps the number of candidate regions", () => {
    const rects = Array.from({ length: 10 }, (_, i) => ({ cx: 50, cy: 10 + i * 20, w: 60, h: 8 }));
    expect(dbBoxes(map(100, 210, rects), 100, 210, { maxCandidates: 4 })).toHaveLength(4);
  });
});
