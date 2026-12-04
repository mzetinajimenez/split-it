import { describe, expect, it } from "vitest";
import {
  detectorInput,
  detectorSize,
  DROP_SCORE,
  readBoxes,
  REC_HEIGHT,
  REC_MIN_WIDTH,
  recogniseLines,
  recogniserInput,
  type OcrModels,
  type Tensor,
} from "@/lib/ocr/engine";
import { autocontrast, fitWithin, resizeGray, rgbaToGray, sample } from "@/lib/ocr/image";
import type { GrayImage } from "@/lib/ocr/types";

const gray = (width: number, height: number, fill = 255): GrayImage => ({
  width,
  height,
  data: new Uint8Array(width * height).fill(fill),
});

describe("image helpers", () => {
  it("fits the longest edge within 2000 px without upscaling", () => {
    expect(fitWithin(4032, 3024)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin(3024, 4032)).toEqual({ width: 1500, height: 2000 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it("converts RGBA to luma", () => {
    const img = rgbaToGray(new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]), 3, 1);
    expect([...img.data]).toEqual([255, 0, 76]);
  });

  it("autocontrast stretches a dim range to full scale, clipping 1% each end", () => {
    const data = new Uint8Array(1000);
    for (let i = 0; i < 1000; i++) data[i] = 100 + (i % 51); // 100..150
    data[0] = 0; // one outlier below the clip
    const out = autocontrast({ width: 1000, height: 1, data });
    expect(Math.min(...out.data)).toBe(0);
    expect(Math.max(...out.data)).toBe(255);
    // The outlier doesn't set the floor: a mid value maps near the middle.
    expect(out.data[25]).toBeGreaterThan(110);
    expect(out.data[25]).toBeLessThan(145);
  });

  it("autocontrast leaves a flat image unchanged", () => {
    const img = gray(10, 10, 128);
    expect([...autocontrast(img).data]).toEqual([...img.data]);
  });

  it("samples bilinearly and resizes", () => {
    const img: GrayImage = { width: 2, height: 1, data: new Uint8Array([0, 200]) };
    expect(sample(img, 1, 0.5)).toBeCloseTo(100);
    expect(resizeGray(img, 4, 1).data[0]).toBe(0);
    expect(resizeGray(img, 4, 1).data[3]).toBe(200);
  });
});

describe("detector and recogniser inputs", () => {
  it("sizes the detector input to multiples of 32, short side ≥ 736, long side ≤ 2000", () => {
    expect(detectorSize(760, 1040)).toEqual({ width: 768, height: 1056 });
    expect(detectorSize(300, 500)).toEqual({ width: 736, height: 1216 });
    expect(detectorSize(500, 2000)).toEqual({ width: 512, height: 2016 });
    expect(detectorSize(1500, 2000)).toEqual({ width: 1504, height: 2016 });
  });

  it("normalises the detector input per channel", () => {
    const t = detectorInput(gray(2, 2, 255));
    expect(t.dims).toEqual([1, 3, 2, 2]);
    expect(t.data[0]).toBeCloseTo((1 - 0.485) / 0.229);
    expect(t.data[8]).toBeCloseTo((1 - 0.406) / 0.225);
  });

  it("crops a box upright at height 48, padded to the minimum width", () => {
    const img = gray(200, 100, 0);
    const t = recogniserInput(img, [
      { x: 10, y: 10 },
      { x: 110, y: 10 },
      { x: 110, y: 30 },
      { x: 10, y: 30 },
    ])!;
    // 100 × 20 → 240 × 48, padded to 320.
    expect(t.dims).toEqual([1, 3, REC_HEIGHT, REC_MIN_WIDTH]);
    expect(t.data[0]).toBeCloseTo(-1); // black
    expect(t.data[300]).toBe(0); // padding
  });

  it("rejects a degenerate box", () => {
    const p = { x: 5, y: 5 };
    expect(recogniserInput(gray(10, 10), [p, p, p, p])).toBeNull();
  });
});

/** Fake models: the detector "sees" two dark bars; the recogniser reads by crop width. */
function fakeModels(log: string[] = []): OcrModels {
  return {
    async detect(input: Tensor) {
      const [, , h, w] = input.dims;
      const data = new Float32Array(h * w);
      const bar = (y0: number, x0: number, x1: number) => {
        for (let y = y0; y < y0 + 10; y++) for (let x = x0; x < x1; x++) data[y * w + x] = 0.95;
      };
      bar(100, 40, 300);
      bar(100, 500, 600);
      bar(200, 40, 200);
      return { data, dims: [1, 1, h, w] };
    },
    async recognise(input: Tensor) {
      log.push(`rec ${input.dims.join("x")}`);
      // Dict: ["x","y","z","1","."]; class = index + 1. Emit something width-dependent.
      const steps = 4;
      const C = 7;
      const data = new Float32Array(steps * C);
      const width = input.dims[3];
      const seq = width > 500 ? [1, 2, 0, 3] : width > REC_MIN_WIDTH ? [4, 5, 4, 0] : [4, 5, 0, 0];
      seq.forEach((c, t) => (data[t * C + c] = 0.97));
      return { data, dims: [1, steps, C] };
    },
  };
}

describe("readBoxes / recogniseLines", () => {
  const dict = ["x", "y", "z", "1", "."];

  it("runs detection, crops each box, decodes it, and rebuilds rows", async () => {
    const log: string[] = [];
    const img = gray(768, 1056);
    const boxes = await readBoxes(img, fakeModels(log), { dict });
    expect(boxes).toHaveLength(3);
    expect(log).toHaveLength(3);
    for (const b of boxes) {
      for (const p of b.box) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(768);
      }
    }
    const lines = await recogniseLines(img, fakeModels(), { dict });
    // Row 1: a wide box ("xyz") and a short one padded to the minimum width ("1."); row 2: "1.1".
    expect(lines.map((l) => l.text)).toEqual(["xyz 1.", "1.1"]);
  });

  it("drops boxes the recogniser reads as blank or below the drop score", async () => {
    const models = fakeModels();
    const weak: OcrModels = {
      detect: models.detect,
      async recognise() {
        const data = new Float32Array(2 * 7);
        data[1] = DROP_SCORE - 0.1;
        data[7] = 1;
        return { data, dims: [1, 2, 7] };
      },
    };
    expect(await readBoxes(gray(768, 1056), weak, { dict })).toEqual([]);
  });

  it("reports progress per box and stops when cancelled", async () => {
    const seen: string[] = [];
    await readBoxes(gray(768, 1056), fakeModels(), { dict, onBox: (d, t) => seen.push(`${d}/${t}`) });
    expect(seen).toEqual(["1/3", "2/3", "3/3"]);
    let calls = 0;
    await expect(
      readBoxes(gray(768, 1056), fakeModels(), { dict, cancelled: () => ++calls > 1 }),
    ).rejects.toThrow("cancelled");
  });
});
