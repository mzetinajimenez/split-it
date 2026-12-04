// lib/ocr/manifest.ts: the scanner's downloadable files (#66), pinned by size and sha256.
//
// Mirrors public/ocr/SOURCES.md (manifest.test.ts keeps the two and the files in step). The
// worker downloads each file once, checks its hash, and keeps it in Cache Storage under
// OCR_CACHE so later scans work offline. Changing any file means bumping OCR_CACHE.

export const OCR_CACHE = "ocr-v1";

export interface OcrFile {
  url: string;
  bytes: number;
  sha256: string;
}

export const OCR_FILES = {
  wasm: {
    url: "/ocr/ort-wasm-simd-threaded.wasm",
    bytes: 14848852,
    sha256: "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d",
  },
  det: {
    url: "/ocr/models/ch_PP-OCRv5_det_mobile.onnx",
    bytes: 4819576,
    sha256: "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
  },
  rec: {
    url: "/ocr/models/ch_PP-OCRv5_rec_mobile.onnx",
    bytes: 16631306,
    sha256: "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
  },
  dict: {
    url: "/ocr/models/ppocrv5_dict.txt",
    bytes: 92395,
    sha256: "1ea29636956177e400af712d9782e7693f3fb25f98617bed10479d2965a836fd",
  },
} as const satisfies Record<string, OcrFile>;

export type OcrFileKey = keyof typeof OCR_FILES;

/** Everything a first scan downloads, in bytes. */
export const OCR_DOWNLOAD_BYTES = Object.values(OCR_FILES).reduce((sum, f) => sum + f.bytes, 0);

/** "about 36 MB" — whole megabytes (10^6), for the first-use download line. */
export function downloadSizeLabel(bytes = OCR_DOWNLOAD_BYTES): string {
  return `about ${Math.max(1, Math.round(bytes / 1e6))} MB`;
}
