// lib/ocr/image.ts: the scanner's pixel preprocessing (#66). Pure: typed arrays in, typed
// arrays out, so it runs the same in the worker and under Vitest.
//
// The #29 evaluation found that a photo downscaled to ≤ 2000 px on its longest edge, turned
// grayscale and autocontrasted (1% clip at each end) reads as well as the full-resolution
// photo, and 2–10× faster.

import type { GrayImage } from "@/lib/ocr/types";

/** Longest edge the scanner works at. */
export const MAX_EDGE = 2000;

/** Integer target size that fits `width × height` inside `maxEdge` (never upscales). */
export function fitWithin(width: number, height: number, maxEdge = MAX_EDGE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= maxEdge) return { width, height };
  const s = maxEdge / long;
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

/** RGBA (canvas ImageData order) → 8-bit luma, ITU-R 601 weights in integer math. */
export function rgbaToGray(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): GrayImage {
  const n = width * height;
  const data = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    data[i] = (rgba[p] * 299 + rgba[p + 1] * 587 + rgba[p + 2] * 114 + 500) / 1000;
  }
  return { width, height, data };
}

/**
 * Stretch the histogram so the darkest `clip` and the brightest `clip` fractions of pixels
 * saturate to 0 and 255 (PIL's `autocontrast(cutoff=1)` for clip = 0.01). A flat image is
 * returned unchanged.
 */
export function autocontrast(img: GrayImage, clip = 0.01): GrayImage {
  const { data } = img;
  const n = data.length;
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[data[i]]++;
  const cut = Math.floor(n * clip);
  let lo = 0;
  for (let acc = 0; lo < 255; lo++) {
    acc += hist[lo];
    if (acc > cut) break;
  }
  let hi = 255;
  for (let acc = 0; hi > 0; hi--) {
    acc += hist[hi];
    if (acc > cut) break;
  }
  if (hi <= lo) return { ...img, data: data.slice() };
  const lut = new Uint8Array(256);
  const range = hi - lo;
  for (let v = 0; v < 256; v++) {
    lut[v] = v <= lo ? 0 : v >= hi ? 255 : Math.round(((v - lo) * 255) / range);
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = lut[data[i]];
  return { ...img, data: out };
}

/** Bilinear sample at a real-valued position (pixel centres at integer + 0.5); edges clamp. */
export function sample(img: GrayImage, x: number, y: number): number {
  const { width, height, data } = img;
  const fx = Math.min(Math.max(x - 0.5, 0), width - 1);
  const fy = Math.min(Math.max(y - 0.5, 0), height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const ax = fx - x0;
  const ay = fy - y0;
  const top = data[y0 * width + x0] * (1 - ax) + data[y0 * width + x1] * ax;
  const bottom = data[y1 * width + x0] * (1 - ax) + data[y1 * width + x1] * ax;
  return top * (1 - ay) + bottom * ay;
}

/** Bilinear resize to an exact size. */
export function resizeGray(img: GrayImage, width: number, height: number): GrayImage {
  if (width === img.width && height === img.height) return img;
  const data = new Uint8Array(width * height);
  const sx = img.width / width;
  const sy = img.height / height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = Math.round(sample(img, (x + 0.5) * sx, (y + 0.5) * sy));
    }
  }
  return { width, height, data };
}
