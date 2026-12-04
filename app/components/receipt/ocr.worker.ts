// The receipt scanner's Web Worker (#66, spec §9.3). Everything heavy happens here, off the
// main thread, and only after the Scan sheet opens: onnxruntime-web is imported by this
// worker alone, so the Receipt page's first-load JS doesn't grow.
//
//   photo → createImageBitmap (EXIF orientation applied; drawing to a canvas drops EXIF,
//   GPS included) → ≤ 2000 px → grayscale → autocontrast → lib/ocr/engine → boxes
//   (the sheet groups them into rows: lib/ocr/rows)
//
// Files come from public/ocr/ (same origin, never a third party). Each one is downloaded
// once with progress, checked against its sha256 in lib/ocr/manifest.ts, and kept in Cache
// Storage under OCR_CACHE so later scans work offline. There's no service worker.
//
// Runs single-threaded unless the page is cross-origin isolated (it isn't today: no
// COOP/COEP headers), and only the plain wasm build is shipped.

import * as ort from "onnxruntime-web/wasm";
import { parseDict } from "@/lib/ocr/ctc";
import { readBoxes, type OcrModels, type Tensor } from "@/lib/ocr/engine";
import { autocontrast, fitWithin, rgbaToGray } from "@/lib/ocr/image";
import { OCR_CACHE, OCR_FILES, type OcrFile } from "@/lib/ocr/manifest";
import type { ScanErrorCode, ScanMessage, ScanRequest } from "@/lib/ocr/protocol";
import type { GrayImage } from "@/lib/ocr/types";

const post = (m: ScanMessage) => (self as unknown as Worker).postMessage(m);

class ScanError extends Error {
  constructor(
    readonly code: ScanErrorCode,
    detail?: string,
  ) {
    super(detail ?? code);
  }
}

async function decode(file: Blob): Promise<GrayImage> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (e) {
    throw new ScanError("decode", String(e));
  }
  const { width, height } = fitWithin(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new ScanError("engine", "no 2d context");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  return autocontrast(rgbaToGray(rgba, width, height));
}

async function openCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  try {
    // Drop scanner caches from older versions: their files are dead weight.
    for (const name of await caches.keys()) {
      if (name.startsWith("ocr-") && name !== OCR_CACHE) await caches.delete(name);
    }
    return await caches.open(OCR_CACHE);
  } catch {
    return null; // e.g. storage blocked: still scan, just without the offline copy
  }
}

async function hex(buf: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Every scanner file, from the cache or (first use) the network with progress. */
async function loadFiles(): Promise<Record<keyof typeof OCR_FILES, ArrayBuffer>> {
  const cache = await openCache();
  const entries = Object.entries(OCR_FILES) as [keyof typeof OCR_FILES, OcrFile][];
  const cached = new Map<string, ArrayBuffer>();
  for (const [key, f] of entries) {
    const hit = await cache?.match(f.url).catch(() => undefined);
    if (hit) cached.set(key, await hit.arrayBuffer());
  }
  const missing = entries.filter(([key]) => !cached.has(key));
  const total = missing.reduce((s, [, f]) => s + f.bytes, 0);
  let loaded = 0;
  if (total > 0) post({ type: "download", loaded, total });

  for (const [key, f] of missing) {
    let res: Response;
    try {
      res = await fetch(f.url);
    } catch (e) {
      throw new ScanError("download", String(e));
    }
    if (!res.ok || !res.body) throw new ScanError("download", `${f.url}: HTTP ${res.status}`);
    const buf = new Uint8Array(f.bytes);
    let at = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > buf.length) throw new ScanError("download", `${f.url}: larger than expected`);
      buf.set(value, at);
      at += value.length;
      loaded += value.length;
      post({ type: "download", loaded, total });
    }
    if (at !== f.bytes || (await hex(buf.buffer)) !== f.sha256) {
      throw new ScanError("download", `${f.url}: checksum mismatch`);
    }
    await cache?.put(f.url, new Response(buf.buffer)).catch(() => undefined);
    cached.set(key, buf.buffer);
  }
  return Object.fromEntries(cached) as Record<keyof typeof OCR_FILES, ArrayBuffer>;
}

async function createModels(files: Record<keyof typeof OCR_FILES, ArrayBuffer>): Promise<OcrModels> {
  // Object form: point at the self-hosted .wasm only. (A folder string would also make ort
  // import its JS glue from there instead of using the copy bundled into this worker.)
  ort.env.wasm.wasmPaths = { wasm: OCR_FILES.wasm.url };
  ort.env.wasm.wasmBinary = files.wasm;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  ort.env.wasm.proxy = false;
  const options: ort.InferenceSession.SessionOptions = { executionProviders: ["wasm"] };
  const det = await ort.InferenceSession.create(new Uint8Array(files.det), options);
  const rec = await ort.InferenceSession.create(new Uint8Array(files.rec), options);
  const run = async (session: ort.InferenceSession, t: Tensor): Promise<Tensor> => {
    const input = new ort.Tensor("float32", t.data, t.dims as number[]);
    const out = await session.run({ [session.inputNames[0]]: input });
    const result = out[session.outputNames[0]];
    const data = result.data as Float32Array;
    input.dispose();
    return { data, dims: result.dims };
  };
  return { detect: (t) => run(det, t), recognise: (t) => run(rec, t) };
}

async function scan(file: Blob) {
  const img = await decode(file);
  const files = await loadFiles();
  let models: OcrModels;
  try {
    models = await createModels(files);
  } catch (e) {
    throw new ScanError("engine", String(e));
  }
  const dict = parseDict(new TextDecoder().decode(files.dict));
  post({ type: "reading", done: 0, total: 0 });
  try {
    const boxes = await readBoxes(img, models, {
      dict,
      onBox: (done, total) => post({ type: "reading", done, total }),
    });
    post({ type: "done", boxes });
  } catch (e) {
    throw new ScanError("engine", String(e));
  }
}

self.onmessage = (e: MessageEvent<ScanRequest>) => {
  if (e.data?.type !== "scan") return;
  scan(e.data.file).catch((err: unknown) => {
    const code = err instanceof ScanError ? err.code : "engine";
    post({ type: "error", code, detail: err instanceof Error ? err.message : String(err) });
  });
};
